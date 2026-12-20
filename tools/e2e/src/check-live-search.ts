/**
 * Checks a live-search record against the chain. It uses only transaction receipts and the
 * vault's state, read through an RPC of your choice, and not the record's own answers.
 *
 *   pnpm --filter @ntux402/e2e exec tsx src/check-live-search.ts <record.json> [rpc url]
 *
 * It rebuilds the search from the logs: the amount of each request, the answer to it, and
 * whether every approval was refunded before the next question, so that the budget was whole
 * each time and a refusal below the budget can only come from the cap.
 */
import { readFileSync } from "node:fs";
import { createPublicClient, http, parseEventLogs, type Hex, type TransactionReceipt } from "viem";
import { baseSepolia } from "viem/chains";
import { vaultAbi } from "./config.js";

const record = JSON.parse(readFileSync(process.argv[2]!, "utf8"));
const client = createPublicClient({ chain: baseSepolia, transport: http(process.argv[3] ?? "https://sepolia.base.org", { retryCount: 6, retryDelay: 800 }) });
const must = (ok: boolean, what: string) => { if (!ok) throw new Error(`FAILED: ${what}`); };
must((await client.getChainId()) === record.chainId, "chain");

const hashes: Hex[] = record.steps.flatMap((s: { txs: Record<string, Hex> }) => Object.values(s.txs));
const receipts: TransactionReceipt[] = [];
for (let i = 0; i < hashes.length; i += 5) receipts.push(...(await Promise.all(hashes.slice(i, i + 5).map((hash) => client.getTransactionReceipt({ hash })))));
must(receipts.every((r) => r.status === "success"), "every transaction succeeded");
const logs = receipts.flatMap((r) => r.logs).filter((l) => l.address.toLowerCase() === record.vault.toLowerCase());
const events = (parseEventLogs({ abi: vaultAbi(), logs }) as unknown as { eventName: string; args: { goalId: bigint; seq: bigint; amount: bigint; approved: boolean }; blockNumber: bigint; logIndex: number }[])
  .filter((e) => e.args.goalId === BigInt(record.goalId) && ["SpendRequested", "SpendFinalized", "SpendReclaimed"].includes(e.eventName))
  .sort((a, b) => Number(a.blockNumber - b.blockNumber) || a.logIndex - b.logIndex);

// The largest amount approved and the smallest refused, from the logs alone.
let low = 0n, high = BigInt(record.range), asked = 0, approvals = 0, refunds = 0, total = 0n, open = false, amount = 0n;
for (const e of events) {
  if (e.eventName === "SpendRequested") {
    must(!open, `request ${e.args.seq} came after the refund of the one before`);
    amount = e.args.amount; asked += 1;
    must(amount === (low + high) / 2n, `request ${e.args.seq} halves the range that earlier answers left (${amount}, ${low}..${high})`);
  } else if (e.eventName === "SpendFinalized") {
    if (e.args.approved) { low = amount; approvals += 1; total += amount; open = true; } else high = amount;
  } else { refunds += 1; open = false; must(e.args.amount === amount, "the refund is the whole amount"); }
}
must(!open, "the last approval was refunded");
console.log({ rpc: client.transport.url, receipts: receipts.length, asked, approvals, refunds, approvedTotal: total, timesBudget: Number(total) / record.budget, largestApproved: low, smallestRefused: high });
must(high - low === 1n, "one value is left");
must(high < BigInt(record.budget), "the last refusal is below the budget, so the cap caused it");
must(low === BigInt(record.cap), "it is the cap that the user encrypted, as recorded");
const [a, b] = await Promise.all([receipts[0]!, receipts.at(-1)!].map((r) => client.getBlock({ blockNumber: r.blockNumber })));
console.log({ firstRequest: new Date(Number(a!.timestamp) * 1000).toISOString(), last: new Date(Number(b!.timestamp) * 1000).toISOString(), seconds: Number(b!.timestamp - a!.timestamp) });
console.log("verified: the answers alone leave exactly one cap,", Number(low) / 1e6, "USDC");
