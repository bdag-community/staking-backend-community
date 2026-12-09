import assert from "node:assert/strict";
import test from "node:test";
import { verifyNetworkIdentity } from "../src/indexing/network-identity";
import { readFileSync } from 'node:fs';
import type { MainnetProfile } from '../src/lib/mainnet-profile';

const genesis = `0x${"a".repeat(64)}`;
const provider = (chainId = "0x1f48", hash = genesis) => ({ send: async () => chainId, getBlock: async () => ({ hash }) });

test("indexer identity validates the RPC chain response and configured genesis before writes", async () => {
  await verifyNetworkIdentity(provider(), 8008, genesis);
  await assert.rejects(verifyNetworkIdentity(provider("0x1"), 8008, genesis), /chainId/);
  await assert.rejects(verifyNetworkIdentity(provider("0x1f48", `0x${"b".repeat(64)}`), 8008, genesis), /genesis/);
  await assert.rejects(verifyNetworkIdentity(provider(), 8008, undefined), /EXPECTED_GENESIS_HASH/);
});

test('Mainnet indexing requires the sealed profile and rejects a same-genesis fork before writing', async () => {
  const profile=JSON.parse(readFileSync(new URL('./fixtures/mainnet-profile.fixture.json',import.meta.url),'utf8')) as MainnetProfile;
  let baselineHash=profile.baseline.hash;
  const source={
    getBlock:async()=>({hash:profile.genesisHash}),
    send:async(method:string,params:unknown[])=>method==='eth_chainId'?'0x57c':params[0]==='0x0'
      ? {hash:profile.genesisHash,stateRoot:profile.genesisStateRoot}
      : {hash:baselineHash,stateRoot:profile.baseline.stateRoot},
  };
  await assert.rejects(verifyNetworkIdentity(source,1404,profile.genesisHash),/Mainnet.*profile/i);
  await verifyNetworkIdentity(source,1404,profile.genesisHash,profile);
  baselineHash='0x'+'ff'.repeat(32);
  await assert.rejects(verifyNetworkIdentity(source,1404,profile.genesisHash,profile),/canonical history/i);
  await assert.rejects(verifyNetworkIdentity(source,1404,profile.genesisHash,{...profile,status:'review'}),/unsealed/i);
});
