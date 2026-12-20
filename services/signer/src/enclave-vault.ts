/**
 * Chain reads for EnclavePolicyVault. It decides in the request itself, so its records differ
 * from PolicyVault's, and this presents them in the shape the escrow signer reads. As in
 * vault.ts, none of it is trusted for safety.
 */

import { createPublicClient, zeroAddress, zeroHash, type Address, type Hex, type PublicClient } from "viem";
import { enclavePolicyVaultAbi, type PaymentInfo } from "@ntux402/shared";
import { rpcTransport, viemChainForId } from "@ntux402/shared/viem";

import { OnChainVaultReader, type GoalRecord, type SpendRecord, type VaultReader } from "./vault.js";

export interface PolicyState {
  readonly payer: Address;
  readonly open: boolean;
  readonly callsRemaining: number;
  readonly seq: bigint;
  readonly stateRoot: Hex;
  readonly credited: bigint;
}

export interface PolicyStateReader {
  chainId(): Promise<number>;
  /** Everything a decision is made from, read in one call and so from one block. */
  policyState(goalId: bigint): Promise<PolicyState | undefined>;
}

export class EnclaveVaultReader implements VaultReader, PolicyStateReader {
  readonly #client: PublicClient;
  readonly #vault: Address;
  /** For the reads both vaults answer alike. */
  readonly #common: OnChainVaultReader;

  constructor(options: { rpcUrl: string; vaultAddress: Address; chainId: number }) {
    this.#client = createPublicClient({
      chain: viemChainForId(options.chainId),
      transport: rpcTransport(options.rpcUrl),
    }) as PublicClient;
    this.#vault = options.vaultAddress;
    this.#common = new OnChainVaultReader({ ...options, client: this.#client });
  }

  chainId = () => this.#common.chainId();
  escrowBinding = () => this.#common.escrowBinding();
  enrollmentSigner = () => this.#common.enrollmentSigner();
  goalEnrollment = (goalId: bigint) => this.#common.goalEnrollment(goalId);
  tokenBalance = (token: Address, holder: Address) => this.#common.tokenBalance(token, holder);
  tokenDomainSeparator = (token: Address) => this.#common.tokenDomainSeparator(token);

  escrowPayment(goalId: bigint, seq: bigint): Promise<PaymentInfo> {
    return this.#common.escrowPayment(goalId, seq);
  }

  policySigner(): Promise<Address> {
    return this.#client.readContract({ address: this.#vault, abi: enclavePolicyVaultAbi, functionName: "policySigner" });
  }

  async policyState(goalId: bigint): Promise<PolicyState | undefined> {
    const state = await this.#client.readContract({
      address: this.#vault,
      abi: enclavePolicyVaultAbi,
      functionName: "policyState",
      args: [goalId],
    });
    return state.payer === zeroAddress ? undefined : state;
  }

  async goal(goalId: bigint): Promise<GoalRecord | undefined> {
    const [owner, payer, relay, asset, callsRemaining, , expiry, seq, open] = await this.#client.readContract({
      address: this.#vault,
      abi: enclavePolicyVaultAbi,
      functionName: "goals",
      args: [goalId],
    });
    return owner === zeroAddress ? undefined : { owner, payer, relay, asset, callsRemaining, expiry, seq, open };
  }

  #record(goalId: bigint, seq: bigint) {
    return this.#client.readContract({
      address: this.#vault,
      abi: enclavePolicyVaultAbi,
      functionName: "spend",
      args: [goalId, seq],
    });
  }

  async spend(goalId: bigint, seq: bigint): Promise<SpendRecord | undefined> {
    const [goal, record] = await Promise.all([this.goal(goalId), this.#record(goalId, seq)]);
    if (!goal || record.amount === 0n) return undefined;
    return {
      payer: goal.payer,
      amount: record.amount,
      payTo: record.payTo,
      asset: goal.asset,
      // This vault records no nonce and no terms hash, and the escrow signer derives its own nonce.
      nonce: zeroHash,
      termsHash: zeroHash,
      validAfter: 0n,
      validBefore: BigInt(record.validBefore),
      finalized: true,
      approved: record.approved,
    };
  }

  async captureDeadline(goalId: bigint, seq: bigint): Promise<number> {
    return (await this.#record(goalId, seq)).captureDeadline;
  }

  async isReclaimed(goalId: bigint, seq: bigint): Promise<boolean> {
    return (await this.#record(goalId, seq)).reclaimed;
  }
}
