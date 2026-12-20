/**
 * Opens the signer, once it knows the vault is one it can serve.
 *
 * This signer can only sign through the escrow, so a vault with no escrow would refuse
 * every signature, and a vault using another escrow or collector would be a vault this
 * signer's signatures are not good for. Either is a mistake to report at boot and not
 * from the first payment.
 *
 * It guards against a mistake and not an attack: an RPC lying at boot could pass it.
 * What holds against the RPC is that this signer has no plain transfer to give.
 */

import { isAddressEqual, type Address, type TypedDataDomain } from "viem";
import { AUTH_CAPTURE_ESCROW, ERC3009_TOKEN_COLLECTOR, enclavePolicyDomain } from "@ntux402/shared";

import { EscrowAuthorizationSigner } from "./escrow-service.js";
import { EnclavePolicy } from "./enclave-policy.js";
import type { EnclaveVaultReader } from "./enclave-vault.js";
import type { KeyStore } from "./keystore.js";
import type { VaultReader } from "./vault.js";

export async function openSigner(options: {
  vault: VaultReader;
  keys: KeyStore;
  chainId: number;
  usdcAddress: Address;
  vaultAddress: Address;
  /** Pinned constants in production. Injected only so a test can use its own. */
  escrow?: Address;
  collector?: Address;
  /** The vault's EIP-712 domain, when it is not an EscrowPolicyVault. */
  enrollmentDomain?: TypedDataDomain;
}): Promise<EscrowAuthorizationSigner> {
  const { vault, keys, chainId, usdcAddress, vaultAddress } = options;
  const escrow = options.escrow ?? AUTH_CAPTURE_ESCROW;
  const collector = options.collector ?? ERC3009_TOKEN_COLLECTOR;

  const binding = await vault.escrowBinding();
  if (!binding) {
    throw new Error(
      `${vaultAddress} has no escrow, and this signer can only sign through one, so it would refuse ` +
        `every signature. Point POLICY_VAULT_ADDRESS at an EscrowPolicyVault.`,
    );
  }
  if (!isAddressEqual(binding.escrow, escrow) || !isAddressEqual(binding.collector, collector)) {
    throw new Error(
      `the vault uses escrow ${binding.escrow} and collector ${binding.collector}, but this signer ` +
        `signs only for ${escrow} and ${collector}.`,
    );
  }
  const signer = new EscrowAuthorizationSigner({
    vault,
    keys,
    config: {
      chainId,
      usdcAddress,
      vaultAddress,
      escrow,
      collector,
      ...(options.enrollmentDomain ? { enrollmentDomain: options.enrollmentDomain } : {}),
    },
  });

  // A vault that trusts another enrollment key would refuse every goal this signer
  // enrolls. Like the checks above, this catches a mistake, not an attack.
  const pinned = await vault.enrollmentSigner();
  const ours = await signer.enrollmentSigner();
  if (!pinned) {
    throw new Error(
      `${vaultAddress} has no enrollmentSigner, so it predates authenticated setup. Deploy a vault ` +
        `with ENROLLMENT_SIGNER=${ours}.`,
    );
  }
  if (!isAddressEqual(pinned, ours)) {
    throw new Error(
      `the vault accepts enrollments from ${pinned}, but this signer's enrollment key is ${ours}. ` +
        `Deploy a vault with ENROLLMENT_SIGNER=${ours}, or run the signer that holds ${pinned}.`,
    );
  }
  return signer;
}

/**
 * The same signer for an EnclavePolicyVault, with the policy engine the vault takes
 * decisions from. Limits registered with it are lost when the process ends.
 */
export async function openEnclaveSigner(options: {
  vault: EnclaveVaultReader;
  keys: KeyStore;
  chainId: number;
  usdcAddress: Address;
  vaultAddress: Address;
}): Promise<{ signer: EscrowAuthorizationSigner; policy: EnclavePolicy }> {
  const { vault, keys, chainId, vaultAddress } = options;
  const pinned = await vault.policySigner();
  const ours = (await keys.policy()).address;
  if (!isAddressEqual(pinned, ours)) {
    throw new Error(`the vault takes decisions from ${pinned}, but this signer's policy key is ${ours}.`);
  }
  const signer = await openSigner({ ...options, enrollmentDomain: enclavePolicyDomain(chainId, vaultAddress) });
  return { signer, policy: await EnclavePolicy.start({ vault, keys, chainId, vaultAddress }) };
}
