/**
 * The whole binary search for an encrypted cap, live, with refunds.
 *
 *   POLICY_VAULT_ADDRESS=... SIGNER_URL=... pnpm --filter @ntux402/e2e exec tsx src/live-search.ts <record.json>
 *
 * C14 in adversary.ts shows four attempts stopping the search. This is the other half: a goal
 * with enough attempts, one purchase and a budget of 0.20 USDC, searched from 0 to 10 USDC.
 * The eight approvals on the way add up to about 1.02 USDC, five times the budget, so the
 * search can only finish if each approval is refunded before the next question.
 *
 * Nothing is signed or paid. The relay's key asks, anyone's may finalize and reclaim, and the
 * relay does both. The search sees only answers; the cap is used to check the result at the end.
 * The record is written after every step, so an interrupted run leaves what it did.
 */

import { writeFileSync } from "node:fs";

import { createPublicClient, createWalletClient, parseEventLogs, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { handleTypes } from "@inco/lightning-js";
import { DEMO_PAYEES } from "@ntux402/shared";
import { rpcTransport, sendingAccount, viemChain } from "@ntux402/shared/viem";
import { SignerClient, VaultRelay, connectLightning, pollForDecision } from "@ntux402/orchestrator";

import { INCO_FEE_ABI, INCO_SINGLETON, formatUsdc, loadDotEnv, networkFromEnv, optional, requiredAddress, requiredHexKey, vaultAbi } from "./config.js";
import { enroll } from "./enroll.js";
import { CAPTURE_WINDOW_SECONDS, NO_KEY_HASH, assertEscrowSigner, assertEscrowVault, decisionSource } from "./escrow.js";

loadDotEnv();

const BUDGET = 200_000n;
const CAP = 137_391n;
const CALLS = 1;
const ATTEMPTS = 30;
const RANGE = 10_000_000n;
/** Short, so an approval can be refunded soon after its answer arrives. */
const HOLD_SECONDS = 24;

const out = process.argv[2];
if (!out) throw new Error("give a file for the record");

const { network, rpcUrl, usdcAddress } = networkFromEnv();
if (network.chainId !== 84532) throw new Error(`this runs on Base Sepolia only, not chain ${network.chainId}`);
const vault = requiredAddress("POLICY_VAULT_ADDRESS");
const signerUrl = optional("SIGNER_URL")!;
const abi = vaultAbi();
const client = createPublicClient({ chain: viemChain(network), transport: rpcTransport(rpcUrl) });
if ((await client.getChainId()) !== 84532) throw new Error("the RPC is not Base Sepolia");
await assertEscrowVault(client, vault);
await assertEscrowSigner(signerUrl, vault);

const user = sendingAccount(requiredHexKey("DEPLOYER_PRIVATE_KEY"));
const wallet = createWalletClient({ account: user, chain: viemChain(network), transport: rpcTransport(rpcUrl) });
const relayKey = requiredHexKey("ORCHESTRATOR_RELAY_KEY");
const relayAddress = privateKeyToAccount(relayKey).address;
const relay = new VaultRelay({ rpcUrl, vaultAddress: vault, relayKey, chainId: network.chainId });
const signer = new SignerClient(signerUrl, undefined, optional("SIGNER_SERVICE_TOKEN") ?? optional("SERVICE_TOKEN"));
const zap = await connectLightning(network, rpcUrl);
const decisions = await decisionSource(zap, client, vault);

const read = <T>(functionName: string, args: readonly unknown[]): Promise<T> =>
  client.readContract({ address: vault, abi, functionName, args } as never) as Promise<T>;

// -------------------------------------------------------------------- the goal

const enrolled = await enroll({ signer, reader: client, vault, owner: user.address, chainId: network.chainId });
const encrypt = async (value: bigint): Promise<Hex> =>
  (await zap.encrypt(value, { accountAddress: user.address, dappAddress: vault, handleType: handleTypes.euint256 })) as Hex;
const [budgetCiphertext, perCallCapCiphertext] = [await encrypt(BUDGET), await encrypt(CAP)];
const fee = (await client.readContract({ address: INCO_SINGLETON, abi: INCO_FEE_ABI, functionName: "getFee" })) as bigint;
const openTx = await wallet.writeContract({
  address: vault,
  abi,
  functionName: "openEnrolledGoal",
  args: [
    {
      budgetCiphertext,
      perCallCapCiphertext,
      callsRemaining: CALLS,
      maxAttempts: ATTEMPTS,
      payer: enrolled.payer,
      relay: relayAddress,
      asset: usdcAddress,
      expiry: BigInt(Math.floor(Date.now() / 1000) + 24 * 3600),
      allowlist: [...DEMO_PAYEES],
    },
    enrolled.enrollmentId,
    enrolled.signature,
  ],
  value: 2n * fee,
} as never);
const opened = parseEventLogs({ abi, eventName: "GoalOpened", logs: (await client.waitForTransactionReceipt({ hash: openTx })).logs })[0];
if (!opened) throw new Error("GoalOpened not emitted");
const goalId = (opened.args as unknown as { goalId: bigint }).goalId;
decisions.limits(goalId, BUDGET, CAP);
console.log(`goal ${goalId} on ${vault}: budget ${formatUsdc(BUDGET)}, cap ${formatUsdc(CAP)}, ${CALLS} purchase, ${ATTEMPTS} attempts\n  ${network.explorer}/tx/${openTx}`);

// ------------------------------------------------------------------ the search

interface Step {
  question: number;
  seq: string;
  amount: string;
  approved: boolean;
  answerMs: number;
  totalMs: number;
  txs: { request: Hex; finalize: Hex; refund?: Hex };
}
const steps: Step[] = [];
const started = Date.now();
let [lo, hi] = [0n, RANGE];
const save = (extra: object = {}): void =>
  writeFileSync(
    out,
    `${JSON.stringify(
      {
        startedAt: new Date(started).toISOString(), chainId: network.chainId, vault, goalId: String(goalId), openTx,
        budget: String(BUDGET), cap: String(CAP), calls: CALLS, attempts: ATTEMPTS, range: String(RANGE), holdSeconds: HOLD_SECONDS,
        steps, interval: [String(lo), String(hi)], ...extra,
      },
      null,
      1,
    )}\n`,
  );
save();

while (hi - lo > 1n) {
  const amount = (lo + hi) / 2n;
  const t0 = Date.now();
  const payBy = BigInt(Math.floor(t0 / 1000) + HOLD_SECONDS);
  const asked = await relay.requestEscrowSpend(
    goalId, amount, DEMO_PAYEES[0]!, "live-search", payBy, Number(payBy) + CAPTURE_WINDOW_SECONDS, NO_KEY_HASH,
  );
  const outcome = await pollForDecision(decisions, asked.decisionHandle, { timeoutMs: 300_000 });
  if (outcome.kind === "timeout") {
    save({ stopped: `no answer to question ${steps.length + 1} in 300 s` });
    throw new Error("Inco did not answer in time");
  }
  const answerMs = Date.now() - t0;
  const { approved, signatures } = outcome.decision;
  const fin = await relay.finalizeDecision(goalId, asked.seq, approved, signatures);
  const step: Step = {
    question: steps.length + 1, seq: String(asked.seq), amount: String(amount), approved, answerMs, totalMs: 0,
    txs: { request: asked.commitTx, finalize: fin.txHash },
  };
  steps.push(step);
  if (approved) {
    lo = amount;
    save();
    await relay.waitUntilVisible(`refund of ${asked.seq}`, () => read<boolean>("isReclaimable", [goalId, asked.seq]), 120_000);
    const refund = await relay.reclaimExpired(goalId, asked.seq);
    if (refund.kind !== "reclaimed") throw new Error(`refund: ${refund.kind}`);
    step.txs.refund = refund.txHash;
    await relay.waitUntilVisible(`purchase back after ${asked.seq}`, async () => (await relay.goal(goalId)).callsRemaining === CALLS, 60_000);
  } else hi = amount;
  step.totalMs = Date.now() - t0;
  save();
  console.log(`${String(step.question).padStart(3)}  ${formatUsdc(amount).padEnd(9)} ${approved ? "yes, refunded" : "no"}`.padEnd(32) + `${(step.totalMs / 1000).toFixed(0)} s  cap in [${formatUsdc(lo)}, ${formatUsdc(hi)})`);
}

// ------------------------------------------------------------------ the result

const hashes = [openTx, ...steps.flatMap((s) => Object.values(s.txs))];
let wei = 0n;
for (const hash of hashes) {
  const r = (await client.getTransactionReceipt({ hash })) as { gasUsed: bigint; effectiveGasPrice: bigint; l1Fee?: bigint; status: string };
  if (r.status !== "success") throw new Error(`${hash} failed`);
  wei += r.gasUsed * r.effectiveGasPrice + (r.l1Fee ?? 0n);
}
const approvals = steps.filter((s) => s.approved);
const result = {
  found: String(lo),
  exact: lo === CAP,
  questions: steps.length,
  approvals: approvals.length,
  approvedTotal: String(approvals.reduce((a, s) => a + BigInt(s.amount), 0n)),
  purchasesLeft: (await relay.goal(goalId)).callsRemaining,
  attemptsLeft: Number(await read<number>("attemptsRemaining", [goalId])),
  seconds: Math.round((Date.now() - started) / 1000),
  transactions: hashes.length,
  feesWei: String(wei),
};
save({ result });
console.log(result);
process.exit(result.exact ? 0 : 1);
