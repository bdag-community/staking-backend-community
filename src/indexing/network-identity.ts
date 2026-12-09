import { ethers } from "ethers";
import { verifyMainnetCanonicalHistory, type MainnetProfile } from '../lib/mainnet-profile';

export interface IdentityProvider {
  send(method: string, params: unknown[]): Promise<unknown>;
  getBlock(blockNumber: number): Promise<{ hash: string | null } | null>;
}

/** Reject an endpoint switch before the indexer writes any derived state. */
export async function verifyNetworkIdentity(provider: IdentityProvider, configuredChainId: number, expectedGenesisHash: string | undefined, mainnetProfile?: MainnetProfile): Promise<void> {
  if (!Number.isSafeInteger(configuredChainId) || configuredChainId <= 0) throw new Error("NETWORK_ID must be a positive integer");
  if (!/^0x[0-9a-fA-F]{64}$/.test(expectedGenesisHash ?? "")) throw new Error("EXPECTED_GENESIS_HASH is required for indexer startup");
  const [chainId, genesis] = await Promise.all([provider.send("eth_chainId", []), provider.getBlock(0)]);
  if (typeof chainId !== 'string' || !/^0x[0-9a-f]+$/i.test(chainId) || BigInt(chainId) !== BigInt(configuredChainId)) throw new Error("Indexer RPC chainId does not match NETWORK_ID");
  if (!genesis?.hash || genesis.hash.toLowerCase() !== expectedGenesisHash!.toLowerCase()) throw new Error("Indexer RPC genesis does not match EXPECTED_GENESIS_HASH");
  if (configuredChainId === 1404) {
    if (!mainnetProfile) throw new Error('A sealed Mainnet profile is required for indexing');
    await verifyMainnetCanonicalHistory(mainnetProfile, (method, params) => provider.send(method, params));
  }
}
