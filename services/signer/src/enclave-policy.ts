/**
 * The policy engine for EnclavePolicyVault, where this enclave holds the limits.
 *
 * Two things can go wrong, and different parts stop them.
 *
 * **Paying too much.** A decision names the state it was made from, the state it leads to and
 * the credits it assumed, and the vault takes it only if those are current. So nothing the
 * RPC says can widen what is paid; a false answer produces a decision the vault refuses.
 *
 * **Giving the limits away.** Here the vault cannot help. A decision tells whoever asked
 * something about the limits as soon as it leaves this process, and the orchestrator can ask
 * and never submit, so the attempts the vault counts bound nothing. Three rules replace them:
 *
 *  - This process counts every distinct answer it gives about one set of limits and stops at
 *    the number the owner chose. The same question gets the same answer and is not counted
 *    again, so a lost response can be fetched. Nothing read from the chain lowers the count.
 *  - Limits are kept in memory only, sealed to a key made when the process starts. A
 *    restarted or second enclave has another key, so replaying the owner's message to it
 *    registers nothing and starts no new count.
 *  - A sealed message opens only for the owner and enrollment it was made for, so it cannot
 *    be registered again under another name.
 *
 * The price is availability: a restart ends every open goal. The payer key is derived and the
 * vault records its enrollment, so the owner can still close the goal and sweep the money.
 * Surviving a restart without reopening the count would need a counter outside the enclave
 * that its operator cannot roll back.
 */

import { encodeAbiParameters, keccak256, toHex, type Address, type Hex } from "viem";
import {
  ENCLAVE_POLICY_TYPES,
  MAX_ESCROW_AMOUNT,
  enclavePolicyDomain,
  type PolicyDecision,
  type PolicyKeyStatement,
  type PolicyLimits,
  type RegistrationStatement,
} from "@ntux402/shared";
import { createSealingKey, limitsHash } from "@ntux402/shared/viem";

import type { PolicyStateReader } from "./enclave-vault.js";
import type { SignOutcome } from "./escrow-service.js";
import type { KeyStore } from "./keystore.js";
import { parseDecisionRequest, parseSealedLimits } from "./schema.js";

export interface EnclavePolicyService {
  keyStatement(): Promise<PolicyKeyStatement>;
  register(body: unknown): Promise<SignOutcome<RegistrationStatement>>;
  decide(body: unknown): Promise<SignOutcome<PolicyDecision>>;
}

interface Registration {
  readonly limits: PolicyLimits;
  readonly initialRoot: Hex;
  /** What was approved in total, in each state this process has signed its way to. */
  readonly spentAt: Map<Hex, bigint>;
  /** Every answer given, by question. Its size is what `maxAnswers` limits. */
  readonly answers: Map<string, { readonly approved: boolean; readonly toRoot: Hex }>;
}

/** A hostile orchestrator can register nonsense, and each entry is kept until the process ends. */
const MAX_REGISTRATIONS = 10_000;

const refuse = (status: number, error: string) => ({ ok: false, status, error }) as const;
const random32 = (): Hex => toHex(globalThis.crypto.getRandomValues(new Uint8Array(32)));

export class EnclavePolicy implements EnclavePolicyService {
  readonly #vault: PolicyStateReader;
  readonly #keys: KeyStore;
  readonly #config: { readonly chainId: number; readonly vaultAddress: Address };
  readonly #sealing: Awaited<ReturnType<typeof createSealingKey>>;
  readonly #byPayer = new Map<string, Registration>();
  #statement: PolicyKeyStatement | undefined;

  private constructor(
    options: { vault: PolicyStateReader; keys: KeyStore; chainId: number; vaultAddress: Address },
    sealing: Awaited<ReturnType<typeof createSealingKey>>,
  ) {
    this.#vault = options.vault;
    this.#keys = options.keys;
    this.#config = { chainId: options.chainId, vaultAddress: options.vaultAddress };
    this.#sealing = sealing;
  }

  static async start(options: {
    vault: PolicyStateReader;
    keys: KeyStore;
    chainId: number;
    vaultAddress: Address;
  }): Promise<EnclavePolicy> {
    return new EnclavePolicy(options, await createSealingKey());
  }

  get #domain() {
    return enclavePolicyDomain(this.#config.chainId, this.#config.vaultAddress);
  }

  async keyStatement(): Promise<PolicyKeyStatement> {
    if (this.#statement) return this.#statement;
    const signer = await this.#keys.policy();
    const encryptionKey = this.#sealing.publicKey;
    const signature = await signer.signTypedData({
      domain: this.#domain,
      types: ENCLAVE_POLICY_TYPES,
      primaryType: "PolicyKey",
      message: { encryptionKey },
    });
    return (this.#statement = { encryptionKey, policySigner: signer.address, signature });
  }

  /**
   * Takes the owner's limits before the goal exists, and returns the root to open it with.
   * The caller is untrusted: it can register limits of its own for any owner, which is why
   * the statement carries `limitsHash` and the console checks it.
   */
  async register(body: unknown): Promise<SignOutcome<RegistrationStatement>> {
    const parsed = parseSealedLimits(body);
    if (!parsed.ok) return refuse(400, parsed.error);
    const { owner, enrollmentId } = parsed.value;

    const limits = await this.#sealing
      .open(parsed.value, { chainId: this.#config.chainId, vault: this.#config.vaultAddress, owner, enrollmentId })
      .catch(() => undefined);
    if (!limits) {
      return refuse(
        400,
        "refused: the limits were not sealed to this enclave for this owner and enrollment. If the enclave " +
          "restarted, fetch /policy-key again.",
      );
    }
    if (limits.maxAnswers === 0) return refuse(400, "refused: maxAnswers must be at least 1.");
    const payer = (await this.#keys.payer(owner, enrollmentId)).address;
    const signer = await this.#keys.policy();

    // From here to the `set`, nothing awaits: two registrations cannot both be first.
    const hash = limitsHash(limits);
    let entry = this.#byPayer.get(payer);
    if (entry && limitsHash(entry.limits) !== hash) {
      return refuse(409, "refused: this enrollment already has other limits. Use a fresh enrollment id.");
    }
    if (!entry) {
      if (this.#byPayer.size >= MAX_REGISTRATIONS) return refuse(503, "refused: too many registrations since start.");
      const initialRoot = this.#root(payer, 0n);
      entry = { limits, initialRoot, spentAt: new Map([[initialRoot, 0n]]), answers: new Map() };
      this.#byPayer.set(payer, entry);
    }

    const message = { payer, owner, enrollmentId, initialRoot: entry.initialRoot, limitsHash: hash };
    const signature = await signer.signTypedData({
      domain: this.#domain,
      types: ENCLAVE_POLICY_TYPES,
      primaryType: "Registration",
      message,
    });
    return { ok: true, value: { ...message, policySigner: signer.address, signature } };
  }

  /**
   * Answers one request. The refusals depend only on public values, so they cost no answer
   * and say nothing about the limits. `seq` is the number the caller expects the request to
   * get: if the RPC is a block behind, that is noticed before an answer is spent on it.
   */
  async decide(body: unknown): Promise<SignOutcome<PolicyDecision>> {
    const parsed = parseDecisionRequest(body);
    if (!parsed.ok) return refuse(400, parsed.error);
    const { goalId, seq, amount, payTo } = parsed.value;
    if (amount === 0n || amount > MAX_ESCROW_AMOUNT) return refuse(400, "refused: the amount is zero or too large.");

    const chainId = await this.#vault.chainId();
    if (chainId !== this.#config.chainId) {
      return refuse(503, `refused: RPC reports chain ${chainId}, expected ${this.#config.chainId}.`);
    }
    const state = await this.#vault.policyState(goalId);
    if (!state) return refuse(404, `refused: goal ${goalId} does not exist.`);
    if (!state.open) return refuse(409, `refused: goal ${goalId} is closed.`);
    if (state.callsRemaining === 0) return refuse(409, `refused: goal ${goalId} has no calls left.`);
    if (seq > state.seq + 1n) return refuse(425, `refused: the next request is ${state.seq + 1n}, as far as the RPC knows.`);
    if (seq <= state.seq) return refuse(409, `refused: request ${seq} has already been made.`);

    const entry = this.#byPayer.get(state.payer);
    if (!entry) {
      return refuse(
        404,
        `refused: this enclave holds no limits for goal ${goalId}. They do not survive a restart; close the goal and sweep it.`,
      );
    }
    const spent = entry.spentAt.get(state.stateRoot);
    if (spent === undefined || state.credited > spent) {
      return refuse(409, `refused: the state reported for goal ${goalId} is not one this enclave signed.`);
    }

    // Nothing awaits between looking an answer up and counting it, so concurrent questions
    // cannot share one place in the count. It is counted before it is signed or sent.
    const question = [goalId, seq, amount, payTo.toLowerCase(), state.stateRoot, state.credited].join("/");
    let answer = entry.answers.get(question);
    if (!answer) {
      if (entry.answers.size >= entry.limits.maxAnswers) {
        return refuse(403, `refused: every answer allowed for goal ${goalId} has been given.`);
      }
      const { budget, perCallCap } = entry.limits;
      const approved = amount <= perCallCap && spent - state.credited + amount <= budget;
      const after = approved ? spent + amount : spent;
      answer = { approved, toRoot: this.#root(state.payer, after) };
      entry.answers.set(question, answer);
      entry.spentAt.set(answer.toRoot, after);
    }

    const decision = { amount, payTo, approved: answer.approved, fromRoot: state.stateRoot, toRoot: answer.toRoot };
    const signer = await this.#keys.policy();
    const signature = await signer.signTypedData({
      domain: this.#domain,
      types: ENCLAVE_POLICY_TYPES,
      primaryType: "Decision",
      message: { goalId, seq, ...decision, credited: state.credited },
    });
    return {
      ok: true,
      value: {
        ...decision,
        goalId: goalId.toString(),
        seq: seq.toString(),
        amount: amount.toString(),
        credited: state.credited.toString(),
        signature,
      },
    };
  }

  /** A commitment to one state. Salted afresh, so no two states share a root and none can be guessed. */
  #root(payer: Address, spent: bigint): Hex {
    return keccak256(
      encodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "bytes32" }], [payer, spent, random32()]),
    );
  }
}
