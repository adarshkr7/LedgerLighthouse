/**
 * Sealing the limits to the enclave, and the console's checks on what comes back.
 *
 * Everything between the console and the enclave passes through the orchestrator, which
 * the threat model assumes is compromised. So the limits are encrypted to the enclave, and
 * the console checks two statements against the vault's `policySigner()`: that the
 * encryption key is the enclave's, and that the root it is about to put on chain stands
 * for the limits it sealed. Without the second, the orchestrator could register larger
 * limits of its own and hand back their root.
 *
 * X25519, HKDF-SHA256 and AES-256-GCM, all from WebCrypto, so the browser and the signer run
 * the same code and the enclave's private key is not extractable.
 */

import {
  concat,
  decodeAbiParameters,
  encodeAbiParameters,
  hexToBytes,
  isAddressEqual,
  keccak256,
  recoverTypedDataAddress,
  toHex,
  type Address,
  type Hex,
} from "viem";

import {
  ENCLAVE_POLICY_TYPES,
  enclavePolicyDomain,
  type PolicyDecision,
  type PolicyKeyStatement,
  type PolicyLimits,
  type RegistrationStatement,
  type SealedLimits,
} from "../chain/enclave-policy.js";

/** What a sealed message is good for. Another owner, goal setup or vault cannot open it. */
export interface SealingContext {
  readonly chainId: number;
  readonly vault: Address;
  readonly owner: Address;
  readonly enrollmentId: Hex;
}

/** Node's types have no CryptoKeyPair. */
interface KeyPair {
  readonly publicKey: CryptoKey;
  readonly privateKey: CryptoKey;
}

const LIMITS = [{ type: "uint256" }, { type: "uint256" }, { type: "uint32" }, { type: "bytes32" }] as const;
const INFO = toHex("ntux402 enclave policy limits v1");

const bytes = (hex: Hex): Uint8Array<ArrayBuffer> => new Uint8Array(hexToBytes(hex));
const subtle = () => globalThis.crypto.subtle;

const encodeLimits = (l: PolicyLimits): Hex => encodeAbiParameters(LIMITS, [l.budget, l.perCallCap, l.maxAnswers, l.salt]);

/** The commitment a registration statement carries. Reveals nothing, because of the salt. */
export function limitsHash(limits: PolicyLimits): Hex {
  return keccak256(encodeLimits(limits));
}

/** The AES key for one message. Both public keys are mixed in, and the ephemeral one is never reused. */
async function messageKey(
  privateKey: CryptoKey,
  peer: Hex,
  ephemeral: Hex,
  recipient: Hex,
  usage: "encrypt" | "decrypt",
): Promise<CryptoKey> {
  const publicKey = await subtle().importKey("raw", bytes(peer), { name: "X25519" }, false, []);
  const shared = await subtle().deriveBits({ name: "X25519", public: publicKey }, privateKey, 256);
  const secret = await subtle().importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return subtle().deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: bytes(concat([ephemeral, recipient])), info: bytes(INFO) },
    secret,
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
}

const cipher = (context: SealingContext) => ({
  name: "AES-GCM",
  // Fixed, which is safe because each key encrypts one message.
  iv: new Uint8Array(12),
  additionalData: bytes(
    encodeAbiParameters(
      [{ type: "uint256" }, { type: "address" }, { type: "address" }, { type: "bytes32" }],
      [BigInt(context.chainId), context.vault, context.owner, context.enrollmentId],
    ),
  ),
});

/** The enclave's side: a key pair that exists only in this process. */
export async function createSealingKey(): Promise<{
  readonly publicKey: Hex;
  open(sealed: SealedLimits, context: SealingContext): Promise<PolicyLimits>;
}> {
  const pair = (await subtle().generateKey({ name: "X25519" }, false, ["deriveBits"])) as unknown as KeyPair;
  const publicKey = toHex(new Uint8Array(await subtle().exportKey("raw", pair.publicKey)));
  return {
    publicKey,
    async open(sealed, context) {
      const key = await messageKey(pair.privateKey, sealed.ephemeralKey, sealed.ephemeralKey, publicKey, "decrypt");
      const plain = await subtle().decrypt(cipher(context), key, bytes(sealed.ciphertext));
      const [budget, perCallCap, maxAnswers, salt] = decodeAbiParameters(LIMITS, toHex(new Uint8Array(plain)));
      return { budget, perCallCap, maxAnswers, salt };
    },
  };
}

/** The console's side. `encryptionKey` must have passed `checkPolicyKey`. */
export async function sealLimits(limits: PolicyLimits, encryptionKey: Hex, context: SealingContext): Promise<SealedLimits> {
  const pair = (await subtle().generateKey({ name: "X25519" }, false, ["deriveBits"])) as unknown as KeyPair;
  const ephemeralKey = toHex(new Uint8Array(await subtle().exportKey("raw", pair.publicKey)));
  const key = await messageKey(pair.privateKey, encryptionKey, ephemeralKey, encryptionKey, "encrypt");
  const ciphertext = await subtle().encrypt(cipher(context), key, bytes(encodeLimits(limits)));
  return { owner: context.owner, enrollmentId: context.enrollmentId, ephemeralKey, ciphertext: toHex(new Uint8Array(ciphertext)) };
}

interface Pinned {
  readonly chainId: number;
  readonly vault: Address;
  /** The vault's `policySigner()`, pinned by the console. */
  readonly policySigner: Address;
}

/** Throws unless the pinned policy signer vouches for this encryption key. */
export async function checkPolicyKey(statement: PolicyKeyStatement, pinned: Pinned): Promise<Hex> {
  const recovered = await recoverTypedDataAddress({
    domain: enclavePolicyDomain(pinned.chainId, pinned.vault),
    types: ENCLAVE_POLICY_TYPES,
    primaryType: "PolicyKey",
    message: { encryptionKey: statement.encryptionKey },
    signature: statement.signature,
  }).catch(() => undefined);
  if (!recovered || !isAddressEqual(recovered, pinned.policySigner)) {
    throw new Error("the encryption key is not signed by the pinned policy signer");
  }
  return statement.encryptionKey;
}

/**
 * Returns the root to open the goal with. Throws unless the pinned policy signer says that
 * root stands for exactly these limits, for this owner, enrollment and payer.
 */
export async function checkRegistration(
  statement: RegistrationStatement,
  expected: Pinned & { readonly owner: Address; readonly enrollmentId: Hex; readonly payer: Address; readonly limits: PolicyLimits },
): Promise<Hex> {
  const hash = limitsHash(expected.limits);
  if (statement.limitsHash.toLowerCase() !== hash) throw new Error("the enclave registered other limits than the ones sealed");
  // Recovered over the expected values, so a statement about anything else does not verify.
  const recovered = await recoverTypedDataAddress({
    domain: enclavePolicyDomain(expected.chainId, expected.vault),
    types: ENCLAVE_POLICY_TYPES,
    primaryType: "Registration",
    message: {
      payer: expected.payer,
      owner: expected.owner,
      enrollmentId: expected.enrollmentId,
      initialRoot: statement.initialRoot,
      limitsHash: hash,
    },
    signature: statement.signature,
  }).catch(() => undefined);
  if (!recovered || !isAddressEqual(recovered, expected.policySigner)) {
    throw new Error("the registration is not signed by the pinned policy signer for this owner, enrollment and payer");
  }
  return statement.initialRoot;
}

/** `policyData` for EnclavePolicyVault's `requestEscrowSpend`. */
export function encodePolicyData(d: Pick<PolicyDecision, "approved" | "toRoot" | "signature">): Hex {
  return encodeAbiParameters([{ type: "bool" }, { type: "bytes32" }, { type: "bytes" }], [d.approved, d.toRoot, d.signature]);
}
