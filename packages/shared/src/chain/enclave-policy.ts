/**
 * The messages of the enclave-held policy, where the signer's enclave keeps the limits and
 * EnclavePolicyVault keeps only commitments. Browser-safe: no viem. The sealing and the
 * checks are in `@ntux402/shared/viem`.
 */

type Hex = `0x${string}`;

/** Must match the vault's `EIP712("EnclavePolicyVault", "1")`. Also the domain of its enrollments. */
export function enclavePolicyDomain(chainId: number, vault: Hex) {
  return { name: "EnclavePolicyVault", version: "1", chainId, verifyingContract: vault } as const;
}

export const ENCLAVE_POLICY_TYPES = {
  /** Checked on chain. Field for field the vault's DECISION_TYPEHASH. */
  Decision: [
    { name: "goalId", type: "uint256" },
    { name: "seq", type: "uint64" },
    { name: "amount", type: "uint256" },
    { name: "payTo", type: "address" },
    { name: "approved", type: "bool" },
    { name: "fromRoot", type: "bytes32" },
    { name: "toRoot", type: "bytes32" },
    { name: "credited", type: "uint256" },
  ],
  /** Checked by the console: this running enclave's encryption key. */
  PolicyKey: [{ name: "encryptionKey", type: "bytes32" }],
  /** Checked by the console: the limits behind `initialRoot` are the ones it sealed. */
  Registration: [
    { name: "payer", type: "address" },
    { name: "owner", type: "address" },
    { name: "enrollmentId", type: "bytes32" },
    { name: "initialRoot", type: "bytes32" },
    { name: "limitsHash", type: "bytes32" },
  ],
} as const;

/** What the owner keeps secret. */
export interface PolicyLimits {
  readonly budget: bigint;
  readonly perCallCap: bigint;
  /** How many distinct answers the enclave may give about these limits, submitted or not. */
  readonly maxAnswers: number;
  /** 32 random bytes, so that `limitsHash` says nothing about the rest. */
  readonly salt: Hex;
}

/** `GET /policy-key`. */
export interface PolicyKeyStatement {
  /** X25519. Made when the enclave starts and never stored, so it dies with the process. */
  readonly encryptionKey: Hex;
  readonly policySigner: Hex;
  readonly signature: Hex;
}

/** `POST /limits`: the limits, readable only by the enclave process whose key sealed them. */
export interface SealedLimits {
  readonly owner: Hex;
  readonly enrollmentId: Hex;
  readonly ephemeralKey: Hex;
  readonly ciphertext: Hex;
}

/** What `POST /limits` returns. */
export interface RegistrationStatement {
  readonly payer: Hex;
  readonly owner: Hex;
  readonly enrollmentId: Hex;
  readonly initialRoot: Hex;
  readonly limitsHash: Hex;
  readonly policySigner: Hex;
  readonly signature: Hex;
}

/** What `POST /decisions` returns. */
export interface PolicyDecision {
  readonly goalId: string;
  readonly seq: string;
  readonly amount: string;
  readonly payTo: Hex;
  readonly approved: boolean;
  readonly fromRoot: Hex;
  readonly toRoot: Hex;
  readonly credited: string;
  readonly signature: Hex;
}
