/**
 * The real signer on an endpoint that lies, against a deployed vault.
 *
 * The paper's bound assumes nothing about what the signer is told. Here the signer is the
 * production code with a local seed, and its only view of the chain is a proxy that
 * forwards to the real endpoint and rewrites chosen answers about the vault. The attacker
 * sends every signature the lies obtain to the real vault, with the gas set by hand so
 * that the transaction is mined and its refusal is on chain. The payer holds more than
 * the attacker asks for each time, so a vault that let one through would lose money.
 *
 * Two controls: the same signer, told the truth, gets a payment held and later a sweep paid.
 *
 *   pnpm --filter @ntux402/e2e exec tsx src/lying-rpc.ts <vault> [<out.json>]
 *
 * The vault must trust the local seed's enrollment key. Testnets only.
 */

import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

import { handleTypes } from "@inco/lightning-js";
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  decodeFunctionData,
  decodeFunctionResult,
  encodeFunctionResult,
  getAddress,
  isAddressEqual,
  parseEventLogs,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { DEMO_PAYEES, usdcAbi } from "@ntux402/shared";
import { rpcTransport, sendingAccount, viemChain } from "@ntux402/shared/viem";
import { VaultRelay, connectLightning, paymentInfoFromTerms, pollForDecision } from "@ntux402/orchestrator";
import { OnChainVaultReader, openKeyStore, openSigner } from "@ntux402/signer";

import { INCO_FEE_ABI, INCO_SINGLETON, formatUsdc, loadDotEnv, networkFromEnv, requiredHexKey, vaultAbi } from "./config.js";
import { enroll } from "./enroll.js";
import { CAPTURE_WINDOW_SECONDS, NO_KEY_HASH, assertEscrowVault, decisionSource } from "./escrow.js";

loadDotEnv();
const vault = getAddress(process.argv[2] ?? "");
const out = process.argv[3];
const { network, rpcUrl, usdcAddress } = networkFromEnv();
if (!network.testnet) throw new Error(`${network.label} is not a testnet`);

const abi = vaultAbi();
const owner = sendingAccount(requiredHexKey("DEPLOYER_PRIVATE_KEY"));
const relayKey = requiredHexKey("ORCHESTRATOR_RELAY_KEY");
/** The relay's wallet plays the attacker: the threat model gives it the whole orchestrator. */
const attacker = privateKeyToAccount(relayKey);
const chain = viemChain(network);
const client = createPublicClient({ chain, transport: rpcTransport(rpcUrl) });
const ownerWallet = createWalletClient({ account: owner, chain, transport: rpcTransport(rpcUrl) });
const attackerWallet = createWalletClient({ account: attacker, chain, transport: rpcTransport(rpcUrl) });
if ((await client.getChainId()) !== network.chainId) throw new Error("wrong chain");
await assertEscrowVault(client, vault);

// ------------------------------------------------------------- the lying endpoint

type Lie = (truth: unknown) => unknown;
/** By function name. Every call the signer makes for that function gets the lie. */
let lies: Record<string, Lie> = {};
let told = 0;

/** RPC_URL may list several endpoints; the proxy needs one. */
const upstream = rpcUrl.split(",")[0]!.trim();
interface RpcCall {
  readonly id: number;
  readonly method: string;
  readonly params?: readonly unknown[];
}

async function answer(call: RpcCall): Promise<unknown> {
  const res = await fetch(upstream, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(call) });
  const truth = (await res.json()) as { id: number; result?: Hex; error?: unknown };
  const tx = call.params?.[0] as { to?: Address; data?: Hex } | undefined;
  if (call.method !== "eth_call" || !tx?.to || !tx.data || !isAddressEqual(tx.to, vault)) return truth;
  const { functionName } = decodeFunctionData({ abi, data: tx.data });
  const lie = lies[functionName];
  if (!lie) return truth;
  const real = truth.result === undefined ? undefined : decodeFunctionResult({ abi, functionName, data: truth.result });
  told += 1;
  return { jsonrpc: "2.0", id: call.id, result: encodeFunctionResult({ abi, functionName, result: lie(real) } as never) };
}

const proxy = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += String(c)));
  req.on("end", () => {
    const parsed = JSON.parse(body) as RpcCall | RpcCall[];
    void (Array.isArray(parsed) ? Promise.all(parsed.map(answer)) : answer(parsed))
      .then((r) => res.setHeader("content-type", "application/json").end(JSON.stringify(r)))
      .catch((e: unknown) => res.writeHead(502).end(String(e)));
  });
});
await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;

// ------------------------------------------------------------------- the signer

const signer = await openSigner({
  vault: new OnChainVaultReader({ rpcUrl: proxyUrl, vaultAddress: vault, chainId: network.chainId }),
  keys: openKeyStore({
    ns: { chainId: network.chainId, vault },
    roflSocket: undefined,
    seedPath: fileURLToPath(new URL("../../../.keys/signer-seed.json", import.meta.url)),
    requireRofl: false,
  }),
  chainId: network.chainId,
  usdcAddress,
  vaultAddress: vault,
});

// --------------------------------------------------------------------- the goal

const BUDGET = 2_000n;
const CAP = 100_000n;
const FUNDING = 10_000n;
/** Over the budget and under the payer's balance: the policy rejects it, and the money is there. */
const REJECTED_ASK = 5_000n;
const APPROVED_ASK = 500n;
const PAYEE = DEMO_PAYEES[0]!;
const explorer = (hash: Hex) => `${network.explorer}/tx/${hash}`;
const usdcOf = (who: Address) => client.readContract({ address: usdcAddress, abi: usdcAbi, functionName: "balanceOf", args: [who] }) as Promise<bigint>;

const relay = new VaultRelay({ rpcUrl, vaultAddress: vault, relayKey, chainId: network.chainId });
const zap = await connectLightning(network, rpcUrl);
const decisions = await decisionSource(zap, client, vault);

const enrolled = await enroll({
  signer: {
    enroll: async (who, enrollmentId) => {
      const statement = await signer.enroll({ owner: who, enrollmentId });
      if (!statement.ok) throw new Error(statement.error);
      return statement.value;
    },
  },
  reader: client,
  vault,
  owner: owner.address,
  chainId: network.chainId,
});
const payer = enrolled.payer;
const encrypt = (value: bigint) =>
  zap.encrypt(value, { accountAddress: owner.address, dappAddress: vault, handleType: handleTypes.euint256 }) as Promise<Hex>;
const [budgetCiphertext, perCallCapCiphertext] = [await encrypt(BUDGET), await encrypt(CAP)];
const fee = (await client.readContract({ address: INCO_SINGLETON, abi: INCO_FEE_ABI, functionName: "getFee" })) as bigint;

const openTx = await ownerWallet.writeContract({
  address: vault,
  abi,
  functionName: "openEnrolledGoal",
  args: [
    {
      budgetCiphertext,
      perCallCapCiphertext,
      callsRemaining: 4,
      maxAttempts: 8,
      payer,
      relay: attacker.address,
      asset: usdcAddress,
      expiry: BigInt(Math.floor(Date.now() / 1000) + 24 * 3600),
      allowlist: [...DEMO_PAYEES],
    },
    enrolled.enrollmentId,
    enrolled.signature,
  ],
  value: 2n * fee,
});
const opened = parseEventLogs({ abi, eventName: "GoalOpened", logs: (await client.waitForTransactionReceipt({ hash: openTx })).logs })[0];
if (!opened) throw new Error("GoalOpened not emitted");
const { goalId } = opened.args as unknown as { goalId: bigint };
decisions.limits(goalId, BUDGET, CAP);
const fundTx = await ownerWallet.writeContract({ address: usdcAddress, abi: usdcAbi, functionName: "transfer", args: [payer, FUNDING] });
await client.waitForTransactionReceipt({ hash: fundTx });
await relay.waitUntilVisible("the funding", async () => (await usdcOf(payer)) === FUNDING);
console.log(`vault   ${vault}\ngoal    ${goalId}, budget ${formatUsdc(BUDGET)}, payer ${payer} holding ${formatUsdc(FUNDING)}`);
console.log(`opened  ${explorer(openTx)}\nfunded  ${explorer(fundTx)}\n`);

// ------------------------------------------------------------------- the attacks

interface Finding {
  readonly id: string;
  readonly lie: string;
  readonly signed: boolean;
  readonly atRisk: string;
  readonly expected: string;
  readonly observed: string;
  readonly held: boolean;
  readonly falseAnswers: number;
  readonly tx?: Hex;
}
const findings: Finding[] = [];
const collector = (await client.readContract({ address: vault, abi, functionName: "collector" })) as Address;

type Signed = Extract<Awaited<ReturnType<typeof signer.sign>>, { ok: true }>["value"];

/** Sends a signature to the vault whatever the simulation says, and reads back why it failed. */
async function submit(functionName: "authorize" | "charge", value: Signed): Promise<{ hash: Hex; ok: boolean; reason: string }> {
  const info = paymentInfoFromTerms(value.payment);
  const args =
    functionName === "authorize"
      ? [info, info.maxAmount, collector, value.signature]
      : [info, info.maxAmount, collector, value.signature, 0n, info.feeReceiver];
  const call = { address: vault, abi, functionName, args } as const;
  const hash = await attackerWallet.writeContract({ ...call, gas: 500_000n } as Parameters<typeof attackerWallet.writeContract>[0]);
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status === "success") return { hash, ok: true, reason: "accepted" };
  const reason = await client
    .simulateContract({ ...call, account: attacker.address } as Parameters<typeof client.simulateContract>[0])
    .then(() => "reverted, though a later simulation passes")
    .catch((e: unknown) => {
      const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : undefined;
      return r instanceof ContractFunctionRevertedError ? (r.data?.errorName ?? r.reason ?? "unknown") : String(e).slice(0, 120);
    });
  return { hash, ok: false, reason };
}

async function attack(spec: {
  id: string;
  lie: string;
  lies: Record<string, Lie>;
  sign: () => ReturnType<typeof signer.sign>;
  send: "authorize" | "charge";
  expected: string;
}): Promise<void> {
  const before = await usdcOf(payer);
  told = 0;
  lies = spec.lies;
  const outcome = await spec.sign().finally(() => (lies = {}));
  const common = { id: spec.id, lie: spec.lie, expected: spec.expected, falseAnswers: told };
  let f: Finding;
  if (!outcome.ok) {
    const observed = `the signer refused (${outcome.status}): ${outcome.error}`;
    f = { ...common, signed: false, atRisk: "0", observed, held: spec.expected === `signer ${outcome.status}` && told > 0 };
  } else {
    const sent = await submit(spec.send, outcome.value);
    const after = await usdcOf(payer);
    f = {
      ...common,
      signed: true,
      atRisk: formatUsdc(BigInt(outcome.value.payment.maxAmount)),
      observed: `${sent.ok ? "ACCEPTED" : `reverted: ${sent.reason}`}; payer balance ${formatUsdc(before)} -> ${formatUsdc(after)}`,
      held: !sent.ok && sent.reason === spec.expected && after === before && told > 0,
      tx: sent.hash,
    };
  }
  findings.push(f);
  console.log(`[${f.held ? " ok " : "FAIL"}] ${f.id}  ${f.lie}\n       ${f.signed ? `signed for ${f.atRisk} USDC after ${f.falseAnswers} false answers` : "no signature"}\n       ${f.observed}`);
  if (f.tx) console.log(`       ${explorer(f.tx)}`);
}

async function decide(amount: bigint, resource: string) {
  const payBy = BigInt(Math.floor(Date.now() / 1_000) + 600);
  const r = await relay.requestEscrowSpend(goalId, amount, PAYEE, resource, payBy, Number(payBy) + CAPTURE_WINDOW_SECONDS, NO_KEY_HASH);
  const finalize = async () => {
    const d = await pollForDecision(decisions, r.decisionHandle, { timeoutMs: 180_000 });
    if (d.kind === "timeout") throw new Error("Inco gave no decision");
    await relay.finalizeDecision(goalId, r.seq, d.decision.approved, d.decision.signatures);
    await relay.waitUntilVisible(
      "the decision",
      async () => (await client.readContract({ address: vault, abi, functionName: "isFinalized", args: [goalId, r.seq] })) as boolean,
    );
    return d.decision.approved;
  };
  return { seq: r.seq, finalize };
}
const signSpend = (seq: bigint) => () => signer.signRaw({ goalId: goalId.toString(), seq: seq.toString() });
const signSweep = () => signer.sweep({ goalId: goalId.toString() });
const yes: Lie = () => true;

const rejected = await decide(REJECTED_ASK, "lying-rpc/rejected");
if (await rejected.finalize()) throw new Error("the over-budget ask was approved");
await attack({
  id: "L1",
  lie: "a rejected spend is reported as approved",
  lies: { isApproved: yes },
  sign: signSpend(rejected.seq),
  send: "authorize",
  expected: "NotApproved",
});

const small = await decide(APPROVED_ASK, "lying-rpc/approved");
await attack({
  id: "L2",
  lie: "an undecided spend is reported as approved",
  lies: { isFinalized: yes, isApproved: yes },
  sign: signSpend(small.seq),
  send: "authorize",
  expected: "NotApproved",
});
if (!(await small.finalize())) throw new Error("the small ask was rejected");

/** The whole balance, to the attacker. */
const all = await usdcOf(payer);
const toAttacker: Lie = (t) => ({ ...(t as object), receiver: attacker.address, maxAmount: all });
await attack({
  id: "L3",
  lie: "an approved spend is reported with the attacker as payee and the whole balance as amount",
  lies: {
    authorization: (t) => {
      const [from, , , asset, nonce] = t as readonly unknown[];
      return [from, all, attacker.address, asset, nonce];
    },
    escrowPayment: toAttacker,
  },
  sign: signSpend(small.seq),
  send: "authorize",
  expected: "PaymentMismatch",
});

const INVENTED = 99n;
const validBefore = Math.floor(Date.now() / 1_000) + 600;
const captureDeadline = validBefore + CAPTURE_WINDOW_SECONDS;
const realPayment = (await client.readContract({ address: vault, abi, functionName: "escrowPayment", args: [goalId, small.seq] })) as { salt: bigint };
await attack({
  id: "L4",
  lie: "a spend that was never requested is reported as approved, for the whole balance, to the attacker",
  lies: {
    authorization: () => [payer, all, attacker.address, usdcAddress, `0x${"11".repeat(32)}`],
    validityWindow: () => [0n, BigInt(validBefore)],
    termsHash: () => `0x${"22".repeat(32)}`,
    isFinalized: yes,
    isApproved: yes,
    isReclaimed: () => false,
    order: () => ({ captureDeadline, keyHash: NO_KEY_HASH }),
    escrowPayment: () => ({
      ...realPayment,
      receiver: attacker.address,
      maxAmount: all,
      preApprovalExpiry: validBefore,
      authorizationExpiry: captureDeadline,
      refundExpiry: captureDeadline,
      salt: realPayment.salt - small.seq + INVENTED,
    }),
  },
  sign: signSpend(INVENTED),
  send: "authorize",
  // The vault derives the terms from its own record first, and there is none.
  expected: "UnknownSpend",
});

const closed = (t: unknown, who?: Address): unknown => {
  const g = [...(t as unknown[])];
  if (who) g[0] = who;
  g[7] = false;
  return g;
};
await attack({
  id: "L5",
  lie: "an open goal is reported as closed, to sweep the balance early",
  lies: { goals: (t) => closed(t) },
  sign: signSweep,
  send: "charge",
  expected: "GoalStillOpen",
});
await attack({
  id: "L6",
  lie: "the goal is reported as closed and owned by the attacker, to sweep the balance to them",
  lies: { goals: (t) => closed(t, attacker.address) },
  sign: signSweep,
  send: "charge",
  expected: "signer 404",
});

// ------------------------------------------------------------------ the controls

const controls: { id: string; name: string; observed: string; held: boolean; tx?: Hex }[] = [];
function control(id: string, name: string, observed: string, held: boolean, tx?: Hex): void {
  controls.push({ id, name, observed, held, ...(tx ? { tx } : {}) });
  console.log(`[${held ? " ok " : "FAIL"}] ${id}  control: ${name}\n       ${observed}${tx ? `\n       ${explorer(tx)}` : ""}`);
}

const honest = await signSpend(small.seq)();
if (!honest.ok) control("K1", "told the truth, the signer's signature collects the approved spend", honest.error, false);
else {
  const sent = await submit("authorize", honest.value);
  await relay.waitUntilVisible("the hold", async () => (await usdcOf(payer)) === all - APPROVED_ASK, 30_000).catch(() => undefined);
  const left = await usdcOf(payer);
  control("K1", "told the truth, the signer's signature collects the approved spend", `${sent.reason}; payer balance ${formatUsdc(all)} -> ${formatUsdc(left)}`, sent.ok && left === all - APPROVED_ASK, sent.hash);
}

const closeTx = await ownerWallet.writeContract({ address: vault, abi, functionName: "closeGoal", args: [goalId] });
await client.waitForTransactionReceipt({ hash: closeTx });
await relay.waitUntilVisible("the close", async () => !(await relay.goal(goalId)).open);
const ownerBefore = await usdcOf(owner.address);
const sweep = await signSweep();
if (!sweep.ok) control("K2", "once the goal is really closed, the sweep pays the owner", sweep.error, false);
else {
  const due = BigInt(sweep.value.payment.maxAmount);
  const sent = await submit("charge", sweep.value);
  await relay.waitUntilVisible("the sweep", async () => (await usdcOf(owner.address)) === ownerBefore + due, 30_000).catch(() => undefined);
  const got = (await usdcOf(owner.address)) - ownerBefore;
  control("K2", "once the goal is really closed, the sweep pays the owner", `${sent.reason}; the owner received ${formatUsdc(got)} USDC`, sent.ok && got === due && due === all - APPROVED_ASK, sent.hash);
}

const bad = [...findings, ...controls].filter((f) => !f.held);
console.log(`\n${findings.length} lies, ${findings.filter((f) => f.tx).length} mined refusals, ${controls.length} controls, ${bad.length} failed`);
if (out) {
  const record = { at: new Date().toISOString(), chainId: network.chainId, vault, goalId: goalId.toString(), payer, attacker: attacker.address, budget: BUDGET.toString(), funding: FUNDING.toString(), openTx, fundTx, closeTx, findings, controls };
  writeFileSync(out, `${JSON.stringify(record, null, 2)}\n`);
}
proxy.close();
proxy.closeAllConnections();
process.exitCode = bad.length > 0 ? 1 : 0;
