/**
 * The enclave-held policy against real contracts, on a local fork. Nothing here touches a
 * real network: every transaction goes to the fork.
 *
 *   anvil --fork-url https://sepolia.base.org --port 8599
 *   forge build --root contracts
 *   ESCROW_ANVIL_RPC=http://127.0.0.1:8599 pnpm --filter @ntux402/e2e exec tsx src/enclave-flow.ts
 *
 * Real: EnclavePolicyVault, the deployed escrow, collector and USDC, and the signer over HTTP.
 * Not real: the enclave. The signer runs in this process with a seed in memory, so this says
 * nothing about attestation or about who can read that memory.
 */

import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  getAddress,
  http,
  parseAbi,
  parseEventLogs,
  toHex,
  type Abi,
  type Address,
  type Chain,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import {
  AUTH_CAPTURE_ESCROW,
  ERC3009_TOKEN_COLLECTOR,
  USDC_BASE_SEPOLIA,
  enclavePolicyVaultAbi,
  type EnrollmentStatement,
  type PolicyDecision,
  type PolicyLimits,
  type RegistrationStatement,
  type SealedLimits,
} from "@ntux402/shared";
import { checkPolicyKey, checkRegistration, encodePolicyData, freshEnrollmentId, sealLimits } from "@ntux402/shared/viem";
import { paymentInfoFromTerms } from "@ntux402/orchestrator";
import {
  EnclaveVaultReader,
  createSignerServer,
  inMemoryKeyStore,
  openEnclaveSigner,
  type PolicyState,
  type SignedEscrowAuthorization,
} from "@ntux402/signer";

const RPC = process.env["ESCROW_ANVIL_RPC"];
if (!RPC || !["127.0.0.1", "localhost"].includes(new URL(RPC).hostname)) {
  throw new Error("Set ESCROW_ANVIL_RPC to a local fork of Base Sepolia. See the top of this file.");
}
const CHAIN_ID = 84532;
const USDC = USDC_BASE_SEPOLIA as Address;
/** Holds test USDC on the forked chain. */
const HOLDER: Address = "0x1111111111111111111111111111111111111111";
const abi = enclavePolicyVaultAbi;
const erc20 = parseAbi(["function transfer(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);

let failures = 0;
function check(label: string, ok: boolean, detail = ""): void {
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures++;
}

// ------------------------------------------------------------------------- setup

const chain: Chain = { ...baseSepolia, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC) });
const rpc = (method: string, params: unknown[]): Promise<unknown> => pub.request({ method, params } as never);
if (!/anvil/i.test(String(await rpc("web3_clientVersion", [])))) throw new Error("ESCROW_ANVIL_RPC is not an Anvil");

// The fork's clock starts at its block; the signer's is the wall clock.
const wall = BigInt(Math.floor(Date.now() / 1000));
if ((await pub.getBlock()).timestamp < wall - 30n) {
  await rpc("evm_setNextBlockTimestamp", [toHex(wall)]);
  await rpc("evm_mine", []);
}
const wallet = async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  await rpc("anvil_setBalance", [account.address, toHex(10n ** 18n)]);
  return createWalletClient({ chain, transport: http(RPC), account });
};
const [owner, relay, vendor] = [await wallet(), await wallet(), await wallet()];
const mined = async (hash: Hex) => {
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`reverted: ${hash}`);
  return receipt;
};
const balance = (who: Address) => pub.readContract({ address: USDC, abi: erc20, functionName: "balanceOf", args: [who] });

const seed = generatePrivateKey();
const keysFor = (vault: Address) => inMemoryKeyStore({ chainId: CHAIN_ID, vault }, seed);
const early = keysFor("0x0000000000000000000000000000000000000000");
const policySigner = (await early.policy()).address;
const artifact = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../../contracts/out/EnclavePolicyVault.sol/EnclavePolicyVault.json", import.meta.url)), "utf8"),
) as { abi: Abi; bytecode: { object: Hex } };
const deployed = await mined(
  await owner.deployContract({
    abi: artifact.abi,
    bytecode: artifact.bytecode.object,
    args: [AUTH_CAPTURE_ESCROW, ERC3009_TOKEN_COLLECTOR, (await early.enrollment()).address, policySigner],
  }),
);
const vault = getAddress(deployed.contractAddress!);
console.log(`\nEnclavePolicyVault ${vault} on the fork`);

/** An endpoint that can be told to lie about the policy state, as the orchestrator's would. */
class Reader extends EnclaveVaultReader {
  lie: Partial<PolicyState> = {};
  override async policyState(goalId: bigint) {
    const truth = await super.policyState(goalId);
    return truth && { ...truth, ...this.lie };
  }
}

/** One run of the signer. The keys outlive it, the limits do not. */
async function startEnclave() {
  const reader = new Reader({ rpcUrl: RPC!, vaultAddress: vault, chainId: CHAIN_ID });
  const { signer, policy } = await openEnclaveSigner({ vault: reader, keys: keysFor(vault), chainId: CHAIN_ID, usdcAddress: USDC, vaultAddress: vault });
  const server = createSignerServer({ signer, policy });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async <T>(path: string, body?: unknown): Promise<{ status: number; value: T; error: string }> => {
    const res = await fetch(url + path, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
    const value = (await res.json()) as T & { error?: string };
    return { status: res.status, value, error: value.error ?? "" };
  };
  return {
    reader,
    call,
    stop: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
let enclave = await startEnclave();

// ---------------------------------------------------------------- the two parties

interface Goal {
  readonly goalId: bigint;
  readonly payer: Address;
  readonly sealed: SealedLimits;
}

/** The owner's console: checks everything the orchestrator hands it, then opens and funds. */
async function openGoal(policy: Omit<PolicyLimits, "salt">, funding: bigint): Promise<Goal> {
  const context = { chainId: CHAIN_ID, vault, owner: owner.account.address, enrollmentId: freshEnrollmentId() };
  const enrolled = (await enclave.call<EnrollmentStatement>("/enrollments", { owner: context.owner, enrollmentId: context.enrollmentId })).value;
  const pinned = { chainId: CHAIN_ID, vault, policySigner: await pub.readContract({ address: vault, abi, functionName: "policySigner" }) };
  const key = await checkPolicyKey((await enclave.call<never>("/policy-key")).value, pinned);
  const limits = { ...policy, salt: freshEnrollmentId() };
  const sealed = await sealLimits(limits, key, context);
  const registered = await enclave.call<RegistrationStatement>("/limits", sealed);
  const root = await checkRegistration(registered.value, { ...context, ...pinned, payer: enrolled.payer, limits });
  const now = (await pub.getBlock()).timestamp;
  const receipt = await mined(
    await owner.writeContract({
      address: vault,
      abi,
      functionName: "openEnrolledGoal",
      args: [
        { callsRemaining: Math.min(5, policy.maxAnswers), maxAttempts: policy.maxAnswers, payer: enrolled.payer, relay: relay.account.address, asset: USDC, expiry: now + 86_400n, allowlist: [vendor.account.address] },
        root,
        context.enrollmentId,
        enrolled.signature,
      ],
    }),
  );
  const { goalId } = parseEventLogs({ abi, eventName: "GoalOpened", logs: receipt.logs })[0]!.args;
  if (funding > 0n) {
    await rpc("anvil_impersonateAccount", [HOLDER]);
    await rpc("anvil_setBalance", [HOLDER, toHex(10n ** 18n)]);
    const holder = createWalletClient({ chain, transport: http(RPC), account: HOLDER });
    await mined(await holder.writeContract({ address: USDC, abi: erc20, functionName: "transfer", args: [enrolled.payer, funding] }));
  }
  return { goalId, payer: enrolled.payer, sealed };
}

const nextSeq = async (goalId: bigint) => (await pub.readContract({ address: vault, abi, functionName: "policyState", args: [goalId] })).seq + 1n;
const ask = async (goalId: bigint, amount: bigint, seq?: bigint) =>
  enclave.call<PolicyDecision>("/decisions", {
    goalId: goalId.toString(),
    seq: (seq ?? (await nextSeq(goalId))).toString(),
    amount: amount.toString(),
    payTo: vendor.account.address,
  });

/** Sends a decision to the vault. Returns the error's name if it refuses. */
async function submit(d: PolicyDecision): Promise<{ seq: bigint; gas: bigint; refused?: undefined } | { refused: string }> {
  const payBy = (await pub.getBlock()).timestamp + 600n;
  try {
    const { request } = await pub.simulateContract({
      account: relay.account,
      address: vault,
      abi,
      functionName: "requestEscrowSpend",
      args: [BigInt(d.goalId), BigInt(d.amount), d.payTo, payBy, Number(payBy) + 600, encodePolicyData(d)],
    });
    const receipt = await mined(await relay.writeContract(request));
    return { seq: BigInt(d.seq), gas: receipt.gasUsed };
  } catch (e) {
    const reverted = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : undefined;
    if (reverted instanceof ContractFunctionRevertedError) return { refused: reverted.data?.errorName ?? "unknown" };
    throw e;
  }
}

/** Asks and submits. Returns whether the vault recorded an approval. */
async function spend(goalId: bigint, amount: bigint) {
  const decision = await ask(goalId, amount);
  if (decision.status !== 200) throw new Error(decision.error);
  const sent = await submit(decision.value);
  if (sent.refused !== undefined) throw new Error(sent.refused);
  return { ...sent, decision: decision.value, approved: (await pub.readContract({ address: vault, abi, functionName: "spend", args: [goalId, sent.seq] })).approved };
}

async function collect(goalId: bigint, seq: bigint): Promise<void> {
  const signed = await enclave.call<SignedEscrowAuthorization>("/authorizations", { goalId: goalId.toString(), seq: seq.toString() });
  if (signed.status !== 200) throw new Error(signed.error);
  const info = paymentInfoFromTerms(signed.value.payment);
  await mined(await relay.writeContract({ address: vault, abi, functionName: "authorize", args: [info, info.maxAmount, ERC3009_TOKEN_COLLECTOR, signed.value.signature] }));
  await mined(await vendor.writeContract({ address: vault, abi, functionName: "claim", args: [goalId, seq] }));
}

// ------------------------------------------------------------------------ the runs

console.log("\na goal of 0.30 USDC, at most 0.20 a payment");
const main = await openGoal({ budget: 300_000n, perCallCap: 200_000n, maxAnswers: 10 }, 400_000n);
const tooMuch = await spend(main.goalId, 200_001n);
check("over the cap: recorded as rejected", !tooMuch.approved);
const early1 = await ask(main.goalId, 50_000n);
const first = await spend(main.goalId, 200_000n);
check("at the cap: recorded as approved", first.approved, `${first.gas} gas`);
await collect(main.goalId, first.seq);
check("the vendor is paid through the escrow", (await balance(vendor.account.address)) === 200_000n);
check("a decision made before that request is refused", (await submit(early1.value)).refused === "StaleState");
check("the same decision cannot be used twice", (await submit(first.decision)).refused === "StaleState");
const forged = await ask(main.goalId, 150_000n);
check("over what is left of the budget: rejected", forged.value.approved === false);
check("a rejection rewritten as an approval is refused", (await submit({ ...forged.value, approved: true })).refused === "StaleState");
check("an approval for another amount is refused", (await submit({ ...forged.value, amount: "1" })).refused === "StaleState");

console.log("\nan RPC that lies to the enclave");
const second = await spend(main.goalId, 100_000n);
check("the rest of the budget: approved", second.approved);
const truth = await pub.readContract({ address: vault, abi, functionName: "policyState", args: [main.goalId] });
enclave.reader.lie = { credited: 300_000n };
const credited = await ask(main.goalId, 200_000n);
enclave.reader.lie = {};
check("told of credits that never happened, it approves over the budget", credited.status === 200 && credited.value.approved);
check("and the vault refuses that approval", (await submit(credited.value)).refused === "StaleState");
enclave.reader.lie = { stateRoot: first.decision.fromRoot };
const rolledBack = await ask(main.goalId, 200_000n);
enclave.reader.lie = {};
check("told of a root from before the first payment, it approves again", rolledBack.status === 200 && rolledBack.value.approved);
check("and the vault refuses that approval", (await submit(rolledBack.value)).refused === "StaleState");
check("the vault's state did not move", (await pub.readContract({ address: vault, abi, functionName: "policyState", args: [main.goalId] })).stateRoot === truth.stateRoot);

console.log("\na payment nobody collects");
await rpc("evm_increaseTime", [601]);
await rpc("evm_mine", []);
await mined(await relay.writeContract({ address: vault, abi, functionName: "reclaimExpired", args: [main.goalId, second.seq] }));
const again = await spend(main.goalId, 100_000n);
check("its amount can be spent again", again.approved);
check("and not a unit more", !(await ask(main.goalId, 1n)).value.approved);

console.log("\nan orchestrator that asks and never submits");
const secret = 137_391n;
const probed = await openGoal({ budget: 5_000_000n, perCallCap: secret, maxAnswers: 4 }, 0n);
let [low, high, answers] = [0n, 1_000_000n, 0];
for (let i = 0; i < 20; i++) {
  const middle = (low + high) / 2n;
  const outcome = await ask(probed.goalId, middle);
  if (outcome.status !== 200) break;
  answers += 1;
  if (outcome.value.approved) low = middle;
  else high = middle;
}
const onChain = await pub.readContract({ address: vault, abi, functionName: "policyState", args: [probed.goalId] });
check("the vault counted nothing", onChain.seq === 0n);
check("the enclave stopped it after the owner's 4 answers", answers === 4, `the cap is known to within ${high - low} of 1000000`);

console.log("\nthe enclave restarts, with the same keys");
await enclave.stop();
enclave = await startEnclave();
check("the owner's old message registers nothing", (await enclave.call("/limits", probed.sealed)).status === 400);
check("no more answers about that goal", (await ask(probed.goalId, 1n)).status === 404);
await mined(await owner.writeContract({ address: vault, abi, functionName: "closeGoal", args: [main.goalId] }));
const left = await balance(main.payer);
const before = await balance(owner.account.address);
const swept = await enclave.call<SignedEscrowAuthorization>("/sweeps", { goalId: main.goalId.toString() });
if (swept.status !== 200) throw new Error(swept.error);
const info = paymentInfoFromTerms(swept.value.payment);
await mined(await relay.writeContract({ address: vault, abi, functionName: "charge", args: [info, info.maxAmount, ERC3009_TOKEN_COLLECTOR, swept.value.signature, 0n, info.feeReceiver] }));
check("the owner still gets the rest of the money back", left === 200_000n && (await balance(owner.account.address)) === before + left, `${left} units`);

await enclave.stop();
console.log(failures === 0 ? "\nall checks passed\n" : `\n${failures} FAILED\n`);
process.exitCode = failures === 0 ? 0 : 1;
