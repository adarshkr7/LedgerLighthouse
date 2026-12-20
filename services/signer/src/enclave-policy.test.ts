/**
 * The enclave-held policy. The vault protects the money and is tested in Baselines.t.sol and on
 * a fork in tools/e2e/src/enclave-flow.ts. What only this process can protect is the
 * secrecy of the limits, so most of this file plays the orchestrator and asks too much.
 */

import type { AddressInfo } from "node:net";
import { beforeEach, describe, expect, it } from "vitest";
import { recoverTypedDataAddress, type Address, type Hex } from "viem";
import { ENCLAVE_POLICY_TYPES, enclavePolicyDomain, type PolicyDecision, type PolicyLimits } from "@ntux402/shared";
import { checkPolicyKey, checkRegistration, limitsHash, sealLimits } from "@ntux402/shared/viem";

import { EnclaveRateLimitError } from "./enclave-limit.js";
import { EnclavePolicy } from "./enclave-policy.js";
import type { PolicyState, PolicyStateReader } from "./enclave-vault.js";
import type { EscrowAuthorizationSigner } from "./escrow-service.js";
import { createSignerServer } from "./http.js";
import { enrollmentIdFrom, inMemoryKeyStore, type KeyStore } from "./keystore.js";

const CHAIN_ID = 84532;
const VAULT: Address = "0x00000000000000000000000000000000000ab0b1";
const OWNER: Address = "0x000000000000000000000000000000000000a11c";
const THIEF: Address = "0x0000000000000000000000000000000000BaDbAd";
const VENDOR: Address = "0x0000000000000000000000000000000000007E57";
const ID = enrollmentIdFrom("goal");
const SEED: Hex = `0x${"5e".repeat(32)}`;
const CONTEXT = { chainId: CHAIN_ID, vault: VAULT, owner: OWNER, enrollmentId: ID } as const;
const LIMITS: PolicyLimits = { budget: 300_000n, perCallCap: 200_000n, maxAnswers: 6, salt: `0x${"a5".repeat(32)}` };

/** What the RPC answers. `submit` is the only honest way to move it; a test may also just set it. */
class FakeVault implements PolicyStateReader {
  chain = CHAIN_ID;
  goals = new Map<bigint, PolicyState>();
  async chainId() {
    return this.chain;
  }
  async policyState(goalId: bigint) {
    return this.goals.get(goalId);
  }
  set(goalId: bigint, over: Partial<PolicyState>) {
    this.goals.set(goalId, { ...this.goals.get(goalId)!, ...over });
  }
  /** Applies a decision if the real vault would. */
  submit(d: PolicyDecision): boolean {
    const g = this.goals.get(BigInt(d.goalId))!;
    if (BigInt(d.seq) !== g.seq + 1n || d.fromRoot !== g.stateRoot || BigInt(d.credited) !== g.credited) return false;
    this.set(BigInt(d.goalId), { seq: g.seq + 1n, stateRoot: d.toRoot, callsRemaining: g.callsRemaining - (d.approved ? 1 : 0) });
    return true;
  }
}

describe("EnclavePolicy", () => {
  let vault: FakeVault;
  let keys: KeyStore;
  let enclave: EnclavePolicy;

  const start = (k: KeyStore = keys) => EnclavePolicy.start({ vault, keys: k, chainId: CHAIN_ID, vaultAddress: VAULT });

  /** The console: seals the limits, registers them, checks the answer and opens goal 1. */
  async function open(limits: PolicyLimits = LIMITS): Promise<void> {
    const policySigner = (await keys.policy()).address;
    const key = await checkPolicyKey(await enclave.keyStatement(), { chainId: CHAIN_ID, vault: VAULT, policySigner });
    const registered = await enclave.register(await sealLimits(limits, key, CONTEXT));
    if (!registered.ok) throw new Error(registered.error);
    const payer = (await keys.payer(OWNER, ID)).address;
    const stateRoot = await checkRegistration(registered.value, { ...CONTEXT, policySigner, payer, limits });
    vault.goals.set(1n, { payer, open: true, callsRemaining: 5, seq: 0n, stateRoot, credited: 0n });
  }

  const ask = (amount: bigint, over: Record<string, unknown> = {}) =>
    enclave.decide({ goalId: "1", seq: (vault.goals.get(1n)!.seq + 1n).toString(), amount: amount.toString(), payTo: VENDOR, ...over });

  async function decided(amount: bigint): Promise<PolicyDecision> {
    const outcome = await ask(amount);
    if (!outcome.ok) throw new Error(outcome.error);
    return outcome.value;
  }

  beforeEach(async () => {
    vault = new FakeVault();
    keys = inMemoryKeyStore({ chainId: CHAIN_ID, vault: VAULT }, SEED);
    enclave = await start();
  });

  describe("the policy", () => {
    it("applies the cap and the budget, and gives reclaimed amounts back", async () => {
      await open();
      const spend = async (amount: bigint) => {
        const d = await decided(amount);
        expect(vault.submit(d)).toBe(true);
        return d.approved;
      };
      expect(await spend(200_001n)).toBe(false); // over the cap
      expect(await spend(200_000n)).toBe(true);
      expect(await spend(100_001n)).toBe(false); // over what is left
      expect(await spend(100_000n)).toBe(true); // exactly what is left
      expect(await spend(1n)).toBe(false);
      vault.set(1n, { credited: 100_000n });
      expect(await spend(100_000n)).toBe(true);
    });

    it("signs the decision the vault checks, with the policy key", async () => {
      await open();
      const d = await decided(100_000n);
      const recovered = await recoverTypedDataAddress({
        domain: enclavePolicyDomain(CHAIN_ID, VAULT),
        types: ENCLAVE_POLICY_TYPES,
        primaryType: "Decision",
        message: { ...d, goalId: 1n, seq: 1n, amount: 100_000n, credited: 0n },
        signature: d.signature,
      });
      expect(recovered).toBe((await keys.policy()).address);
      expect(recovered).not.toBe((await keys.enrollment()).address);
    });
  });

  describe("an orchestrator that asks and never submits", () => {
    /** Distinct questions answered before the enclave stops, over everything a caller or its RPC can vary. */
    async function answersGiven(questions: (i: number) => Promise<{ ok: boolean; status?: number }>): Promise<number> {
      let given = 0;
      for (let i = 0; i < 50; i++) {
        const outcome = await questions(i);
        if (outcome.ok) given += 1;
        else expect(outcome.status).toBe(403);
      }
      return given;
    }

    it("cannot search for the cap: it gets the owner's number of answers and no more", async () => {
      await open();
      let low = 0n;
      let high = 1_000_000n;
      const given = await answersGiven(async () => {
        const middle = (low + high) / 2n;
        const outcome = await ask(middle);
        if (outcome.ok) [low, high] = outcome.value.approved ? [middle, high] : [low, middle];
        return outcome;
      });
      expect(given).toBe(LIMITS.maxAnswers);
      // The vault never saw a request, so its own attempt count never moved.
      expect(vault.goals.get(1n)!.seq).toBe(0n);
      expect(high - low).toBeGreaterThanOrEqual(1_000_000n / 2n ** BigInt(LIMITS.maxAnswers));
    });

    it("gets no more by having its RPC invent progress, credits or other goals", async () => {
      await open();
      const real = vault.goals.get(1n)!;
      const roots = [real.stateRoot];
      const given = await answersGiven(async (i) => {
        vault.goals.set(BigInt(i + 1), { ...real, seq: BigInt(i), stateRoot: roots[i % roots.length]!, callsRemaining: 99 });
        const outcome = await enclave.decide({ goalId: `${i + 1}`, seq: `${i + 1}`, amount: `${100 + i}`, payTo: VENDOR });
        if (outcome.ok) roots.push(outcome.value.toRoot);
        return outcome;
      });
      expect(given).toBe(LIMITS.maxAnswers);
    });

    it("counts a changed credit total as another question", async () => {
      await open({ ...LIMITS, maxAnswers: 2 });
      vault.submit(await decided(150_000n));
      expect((await ask(160_000n)).ok).toBe(true);
      vault.set(1n, { credited: 150_000n });
      expect(await ask(160_000n)).toMatchObject({ ok: false, status: 403 });
    });

    it("cannot slip extra questions in at the same moment", async () => {
      await open();
      const outcomes = await Promise.all(Array.from({ length: 40 }, (_, i) => ask(BigInt(1_000 + i))));
      expect(outcomes.filter((o) => o.ok)).toHaveLength(LIMITS.maxAnswers);
    });

    it("learns nothing from asking the same thing again, which costs nothing", async () => {
      await open({ ...LIMITS, maxAnswers: 1 });
      const first = await ask(100_000n);
      expect(first.ok).toBe(true);
      expect(await ask(100_000n)).toEqual(first);
      expect(await ask(100_001n)).toMatchObject({ ok: false, status: 403 });
    });

    it("cannot start a new count by registering the same message again", async () => {
      const key = (await enclave.keyStatement()).encryptionKey;
      const sealed = await sealLimits({ ...LIMITS, maxAnswers: 1 }, key, CONTEXT);
      const first = await enclave.register(sealed);
      if (!first.ok) throw new Error(first.error);
      vault.goals.set(1n, { payer: first.value.payer as Address, open: true, callsRemaining: 5, seq: 0n, stateRoot: first.value.initialRoot, credited: 0n });
      expect((await ask(1n)).ok).toBe(true);
      expect(await enclave.register(sealed)).toEqual(first);
      expect(await ask(2n)).toMatchObject({ ok: false, status: 403 });
    });

    it("cannot register the message under an owner or enrollment of its own", async () => {
      const key = (await enclave.keyStatement()).encryptionKey;
      const sealed = await sealLimits(LIMITS, key, CONTEXT);
      expect(await enclave.register({ ...sealed, owner: THIEF })).toMatchObject({ ok: false, status: 400 });
      expect(await enclave.register({ ...sealed, enrollmentId: enrollmentIdFrom("another") })).toMatchObject({ ok: false, status: 400 });
    });

    it("cannot start a new count in a restarted or second enclave with the same keys", async () => {
      const sealed = await sealLimits(LIMITS, (await enclave.keyStatement()).encryptionKey, CONTEXT);
      const registered = await enclave.register(sealed);
      if (!registered.ok) throw new Error(registered.error);
      vault.goals.set(1n, { payer: registered.value.payer as Address, open: true, callsRemaining: 5, seq: 0n, stateRoot: registered.value.initialRoot, credited: 0n });
      enclave = await start();
      expect(await enclave.register(sealed)).toMatchObject({ ok: false, status: 400 });
      expect(await ask(1n)).toMatchObject({ ok: false, status: 404 });
    });
  });

  describe("what the console checks", () => {
    const pinned = async () => ({ chainId: CHAIN_ID, vault: VAULT, policySigner: (await keys.policy()).address });

    it("rejects an encryption key the policy signer did not sign", async () => {
      const honest = await enclave.keyStatement();
      const other = await start(inMemoryKeyStore({ chainId: CHAIN_ID, vault: VAULT }));
      await expect(checkPolicyKey(await other.keyStatement(), await pinned())).rejects.toThrow(/not signed/);
      const swapped = { ...honest, encryptionKey: (await other.keyStatement()).encryptionKey };
      await expect(checkPolicyKey(swapped, await pinned())).rejects.toThrow(/not signed/);
    });

    /* The orchestrator gets there first with limits of its own, then passes the root on. */
    it("rejects the root of limits the orchestrator registered in the owner's place", async () => {
      const key = (await enclave.keyStatement()).encryptionKey;
      const generous = { ...LIMITS, budget: 10n ** 12n, perCallCap: 10n ** 12n };
      const theirs = await enclave.register(await sealLimits(generous, key, CONTEXT));
      if (!theirs.ok) throw new Error(theirs.error);
      const expected = { ...CONTEXT, ...(await pinned()), payer: (await keys.payer(OWNER, ID)).address, limits: LIMITS };

      await expect(checkRegistration(theirs.value, expected)).rejects.toThrow(/other limits/);
      await expect(checkRegistration({ ...theirs.value, limitsHash: limitsHash(LIMITS) }, expected)).rejects.toThrow(/not signed/);
      expect(await enclave.register(await sealLimits(LIMITS, key, CONTEXT))).toMatchObject({ ok: false, status: 409 });
    });

    it("rejects an honest statement with another root put in", async () => {
      const key = (await enclave.keyStatement()).encryptionKey;
      const ours = await enclave.register(await sealLimits(LIMITS, key, CONTEXT));
      if (!ours.ok) throw new Error(ours.error);
      const expected = { ...CONTEXT, ...(await pinned()), payer: ours.value.payer as Address, limits: LIMITS };
      expect(await checkRegistration(ours.value, expected)).toBe(ours.value.initialRoot);
      await expect(checkRegistration({ ...ours.value, initialRoot: `0x${"77".repeat(32)}` }, expected)).rejects.toThrow(/not signed/);
      await expect(checkRegistration(ours.value, { ...expected, payer: THIEF })).rejects.toThrow(/not signed/);
    });

    it("sends the limits in a form that shows nothing, not even their size", async () => {
      const key = (await enclave.keyStatement()).encryptionKey;
      const small = await sealLimits({ ...LIMITS, budget: 1n }, key, CONTEXT);
      const large = await sealLimits({ ...LIMITS, budget: 2n ** 100n }, key, CONTEXT);
      expect(small.ciphertext).toHaveLength(large.ciphertext.length);
      expect(small.ciphertext).not.toContain(LIMITS.perCallCap.toString(16));
      const changed = (small.ciphertext.slice(0, -2) + (small.ciphertext.endsWith("00") ? "01" : "00")) as Hex;
      expect(await enclave.register({ ...small, ciphertext: changed })).toMatchObject({ ok: false, status: 400 });
      // A low-order point would make the shared secret a constant anyone can compute.
      expect(await enclave.register({ ...small, ephemeralKey: `0x${"00".repeat(32)}` })).toMatchObject({ ok: false, status: 400 });
    });
  });

  describe("refusals", () => {
    const cases: [string, number, () => void, Record<string, unknown>?][] = [
      ["the RPC is on another chain", 503, () => void (vault.chain = 1)],
      ["the goal does not exist", 404, () => undefined, { goalId: "9" }],
      ["the goal is closed", 409, () => vault.set(1n, { open: false })],
      ["no calls are left", 409, () => vault.set(1n, { callsRemaining: 0 })],
      ["the RPC is behind", 425, () => undefined, { seq: "2" }],
      ["the request was already made", 409, () => vault.set(1n, { seq: 1n }), { seq: "1" }],
      ["the goal names a payer registered nowhere", 404, () => vault.set(1n, { payer: THIEF })],
      ["the root is not one it signed", 409, () => vault.set(1n, { stateRoot: `0x${"99".repeat(32)}` })],
      ["more is credited than was ever approved", 409, () => vault.set(1n, { credited: 1n })],
      ["the amount is zero", 400, () => undefined, { amount: "0" }],
      ["the amount does not fit the escrow", 400, () => undefined, { amount: (2n ** 120n).toString() }],
      ["a field is unknown", 400, () => undefined, { credited: "0" }],
    ];
    it.each(cases)("refuses when %s, and it costs no answer", async (_name, status, arrange, over) => {
      await open({ ...LIMITS, maxAnswers: 1 });
      const before = new Map(vault.goals);
      arrange();
      const outcome = await ask(100_000n, over);
      expect(outcome).toMatchObject({ ok: false, status });
      expect(JSON.stringify(outcome)).not.toMatch(/300000|200000|signature/);
      vault.goals = before;
      vault.chain = CHAIN_ID;
      expect((await ask(100_000n)).ok).toBe(true);
    });

    /* Counted before it is signed, so a failure in between must not lose it. */
    it("still has the answer after signing it failed", async () => {
      await open({ ...LIMITS, maxAnswers: 1 });
      const policy = keys.policy.bind(keys);
      keys.policy = async () => {
        throw new EnclaveRateLimitError("derive", 1, 240);
      };
      await expect(ask(100_000n)).rejects.toThrow(EnclaveRateLimitError);
      keys.policy = policy;
      expect(await ask(100_001n)).toMatchObject({ ok: false, status: 403 });
      expect(await ask(100_000n)).toMatchObject({ ok: true, value: { approved: true } });
    });

    it("takes a payee in any letter case, as one question", async () => {
      await open({ ...LIMITS, maxAnswers: 1 });
      const mixed = "0x0000000000000000000000000000000000007e5F";
      const first = await ask(100_000n, { payTo: mixed });
      expect(first).toMatchObject({ ok: true });
      expect(await ask(100_000n, { payTo: mixed.toLowerCase() })).toEqual(first);
    });
  });

  describe("over HTTP", () => {
    async function serve<T>(policy: EnclavePolicy | undefined, run: (url: string) => Promise<T>): Promise<T> {
      const server = createSignerServer({ signer: {} as EscrowAuthorizationSigner, ...(policy ? { policy } : {}) });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        return await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    }
    const post = (url: string, body: unknown) =>
      fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    it("has no policy routes unless the signer was started with a policy", async () => {
      await serve(undefined, async (url) => {
        expect((await fetch(`${url}/policy-key`)).status).toBe(404);
        for (const path of ["/limits", "/decisions"]) expect((await post(url + path, {})).status).toBe(404);
      });
    });

    it("serves the key, a registration and a decision", async () => {
      await open();
      await serve(enclave, async (url) => {
        expect(await (await fetch(`${url}/policy-key`)).json()).toEqual(await enclave.keyStatement());
        expect((await post(`${url}/limits`, { owner: OWNER })).status).toBe(400);
        const decision = await post(`${url}/decisions`, { goalId: "1", seq: "1", amount: "100000", payTo: VENDOR });
        expect(decision.status).toBe(200);
        expect(await decision.json()).toMatchObject({ approved: true, amount: "100000" });
      });
    });
  });
});
