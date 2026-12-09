import { ethers } from 'ethers';
import { validateMainnetProfile, verifyMainnetReadContext, type MainnetProfile } from '../lib/mainnet-profile';
type Entry = {address:string;fromBlock:number;toBlock?:number;kind?:string;version?:string};
type Reader = {getBlock:(number:number)=>Promise<{hash:string|null}|null>;getCode:(address:string,block:number)=>Promise<string>;
 getBlockNumber?:()=>Promise<number>;getStorage?:(address:string,slot:string,block:number)=>Promise<string>;
 send?:(method:string,params:unknown[])=>Promise<unknown>};
type MainnetActivationScope = {profile:MainnetProfile;confirmations:number};
export function nextIndexBlock(boundary:number, latest:number) {
  return Math.max(boundary, latest > 0 ? latest + 1 : 0);
}
/** This is a deployment-scoped index, not a claim to cover pre-deployment history. */
export async function verifyIndexingBoundary(provider: Reader, block:number, hash:string|undefined, registry:readonly Entry[], retained?:{number:number;hash:string}|null, mainnet?:MainnetActivationScope) {
  if (mainnet) return verifyMainnetActivationBoundary(provider,block,hash,registry,retained,mainnet);
  if (!block && !hash) return 0;
  if (!Number.isSafeInteger(block) || block < 1 || !/^0x[0-9a-f]{64}$/i.test(hash ?? '')) throw new Error('A deployment boundary and hash are required together');
  if (!registry.length || registry.some(item=>item.fromBlock < block)) throw new Error('The registry must start at or after its deployment boundary');
  if ((await provider.getBlock(block))?.hash?.toLowerCase() !== hash!.toLowerCase()) throw new Error('Deployment boundary hash mismatch');
  // This row can only be committed by the canonical range index after the
  // original deployment check succeeded. Recheck its header against the node
  // on every restart; do not require a non-archive node to retain old trie data.
  if (retained) {
    if(retained.number!==block || retained.hash.toLowerCase()!==hash!.toLowerCase())throw new Error('Retained deployment checkpoint mismatch');
    return block;
  }
  for (const item of registry) {
    if (await provider.getCode(item.address,block-1) !== '0x') throw new Error('Contract already existed before the indexing boundary');
    if (await provider.getCode(item.address,block) === '0x') throw new Error('Contract absent at its deployment boundary');
  }
  return block;
}

async function verifyMainnetActivationBoundary(provider:Reader,block:number,hash:string|undefined,registry:readonly Entry[],retained:{number:number;hash:string}|null|undefined,{profile,confirmations}:MainnetActivationScope) {
  validateMainnetProfile(profile);
  if(!Number.isSafeInteger(block)||block<1||!/^0x[0-9a-f]{64}$/i.test(hash??''))throw Error('Mainnet activation boundary and hash are required');
  if(!Number.isSafeInteger(confirmations)||confirmations<64||!provider.getBlockNumber||await provider.getBlockNumber()<block+confirmations)throw Error('Mainnet activation requires at least 64 confirmations');
  if(!provider.send||!provider.getStorage)throw Error('Mainnet activation proof reads unavailable');
  const expected:Record<string,string>={staking:profile.stakingProxy,miningCredential:profile.contracts.miningCredential,stakingCredential:profile.contracts.stakingCredential,
   governance:profile.contracts.governor,chainTallyReader:profile.epochClock.reader,governanceHub:profile.runtimePins.hub.address};
  const legacy=registry.filter(entry=>entry.address.toLowerCase()===profile.legacyStakingProxy.toLowerCase());
  if(legacy.length!==1||legacy[0].kind!=='staking'||legacy[0].version!=='v1'||legacy[0].fromBlock!==0||legacy[0].toBlock!==undefined)throw Error('Mainnet legacy exits must retain their full contract range');
  const fresh=registry.filter(entry=>entry!==legacy[0]);
  if(fresh.length!==Object.keys(expected).length||Object.entries(expected).some(([kind,address])=>fresh.filter(entry=>entry.kind===kind&&entry.address.toLowerCase()===address.toLowerCase()&&entry.fromBlock===block&&entry.toBlock===undefined).length!==1))throw Error('Mainnet registry does not match the sealed activation profile');
  if((await provider.getBlock(block))?.hash?.toLowerCase()!==hash!.toLowerCase())throw Error('Mainnet activation boundary hash mismatch');
  if(retained&&(retained.number!==block||retained.hash.toLowerCase()!==hash!.toLowerCase()))throw Error('Retained Mainnet activation checkpoint mismatch');
  const at=retained?await provider.getBlockNumber():block;
  const markerSlot=ethers.id('bdag.mainnet.dao.staking.v2.activation');
  if(BigInt(await provider.getStorage(profile.epochClock.reader,markerSlot,at))!==BigInt(block))throw Error('Mainnet activation marker does not match the indexing boundary');
  if(!retained){
   if(BigInt(await provider.getStorage(profile.epochClock.reader,markerSlot,block-1))!==0n)throw Error('Mainnet marker was already set before this activation boundary');
   if(await provider.getCode(profile.stakingProxy,block-1)!=='0x')throw Error('Staking V2 existed before this activation boundary');
  }
  await verifyMainnetReadContext(profile,(method,params)=>provider.send!(method,params.map(value=>value==='latest'?ethers.toQuantity(at):value)),ethers.keccak256);
  if((await provider.getBlock(block))?.hash?.toLowerCase()!==hash!.toLowerCase())throw Error('Mainnet activation boundary changed during verification');
  return block;
}
