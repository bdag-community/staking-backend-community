import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyIndexingBoundary, nextIndexBlock } from '../src/indexing/start-boundary';
import { readFileSync } from 'node:fs';
import { ethers } from 'ethers';
import * as canonical from '../src/indexing/canonical';
const hash = `0x${'a'.repeat(64)}`;
const address = `0x${'1'.repeat(40)}`;
const provider = {getBlock:async()=>({hash}),getCode:async(_:string,block:number)=>block===100?'0x1234':'0x'};
test('a scoped fresh index starts at the verified deployment, never at an arbitrary head',async()=>{
  assert.equal(await verifyIndexingBoundary(provider,100,hash,[{address,fromBlock:100}]),100);
  assert.equal(nextIndexBlock(100,0),100);
  assert.equal(nextIndexBlock(100,150),151);
  assert.equal(nextIndexBlock(0,0),0);
  await assert.rejects(verifyIndexingBoundary(provider,100,`0x${'b'.repeat(64)}`,[{address,fromBlock:100}]),/hash/);
  await assert.rejects(verifyIndexingBoundary({...provider,getCode:async()=> '0x1234'},100,hash,[{address,fromBlock:100}]),/before/);
  await assert.rejects(verifyIndexingBoundary(provider,100,hash,[{address,fromBlock:0}]),/registry/);
  await assert.rejects(verifyIndexingBoundary(provider,100,undefined,[{address,fromBlock:100}]),/hash/);
});

test('bounded indexing options reject lowered Mainnet confirmations and cap each catch-up range',()=>{
 const options=(canonical as unknown as {indexingOptions:(input:Record<string,unknown>)=>{scope:string;batchSize:number;concurrency:number}}).indexingOptions;
 assert.equal(typeof options,'function');
 assert.deepEqual(options({chainId:1404,scope:'mainnet-activation',fromBlock:100,confirmations:64,batchSize:200,concurrency:8}),{scope:'mainnet-activation',batchSize:200,concurrency:8});
 for(const override of [{chainId:1043},{confirmations:63},{fromBlock:0},{batchSize:501},{concurrency:17},{scope:'skip-history'}])assert.throws(()=>options({chainId:1404,scope:'mainnet-activation',fromBlock:100,confirmations:64,batchSize:200,concurrency:8,...override}));
});

test('activation-scoped coverage distinguishes current reward history from incomplete legacy history',()=>{
 const coverage=(canonical as unknown as {indexCoverage:(input:Record<string,unknown>)=>{status:string;confirmedHead:number;legacy:{eventHistoryComplete:boolean;poolDiscoveryComplete:boolean}}}).indexCoverage;
 assert.equal(typeof coverage,'function');
 const input={scope:'mainnet-activation',fromBlock:100,head:300,confirmations:64,indexedThroughBlock:236,legacyIndexedThroughBlock:99};
 assert.deepEqual(coverage(input).legacy,{eventHistoryComplete:true,eventsIndexedThroughBlock:99,poolDiscoveryComplete:false});
 assert.equal(coverage(input).confirmedHead,236);assert.equal(coverage(input).status,'ready');
 assert.equal(coverage({...input,legacyIndexedThroughBlock:null}).legacy.eventHistoryComplete,false);
 assert.equal(coverage({...input,indexedThroughBlock:null}).status,'catching-up');
 assert.equal(coverage({...input,head:600}).status,'catching-up');
 assert.throws(()=>coverage({...input,indexedThroughBlock:237}),/confirm/i);
});

test('index coverage rejects an index watermark from another canonical branch',async()=>{
 const read=(canonical as unknown as {verifyCoverageBoundary:(indexed:{number:number;hash:string}|null,read:(n:number)=>Promise<{hash:string}|null>)=>Promise<void>}).verifyCoverageBoundary;
 assert.equal(typeof read,'function');
 await read(null,async()=>({hash}));await read({number:10,hash},async()=>({hash}));
 await assert.rejects(read({number:10,hash},async()=>({hash:'0x'+'b'.repeat(64)})),/canonical/i);
});

test('activation-scoped recovery cannot erase evidence below its verified boundary',()=>{
 const target=(canonical as unknown as {reorgRewindTarget:(ancestor:number,boundary:number,scope:string)=>number}).reorgRewindTarget;
 assert.equal(typeof target,'function');
 assert.equal(target(110,100,'mainnet-activation'),110);
 assert.throws(()=>target(99,100,'mainnet-activation'),/activation/i);
 assert.throws(()=>target(-1,100,'mainnet-activation'),/activation/i);
 assert.equal(target(-1,0,'full-history'),-1);
});

test('Mainnet activation scope proves the transition and permits preserved legacy history without claiming it indexed',async()=>{
 const profile=JSON.parse(readFileSync(new URL('./fixtures/mainnet-profile.fixture.json',import.meta.url),'utf8'));
 for(const pin of Object.values(profile.runtimePins) as Array<{codeHash:string}>)pin.codeHash=ethers.keccak256('0x6000');
 profile.epochClock.codeHash=ethers.keccak256('0x6000');
 const registry=[{address:profile.legacyStakingProxy,fromBlock:0,kind:'staking',version:'v1'},
  ...[['staking',profile.stakingProxy],['miningCredential',profile.contracts.miningCredential],['stakingCredential',profile.contracts.stakingCredential],['governance',profile.contracts.governor],['chainTallyReader',profile.epochClock.reader],['governanceHub',profile.runtimePins.hub.address]].map(([kind,address])=>({address,fromBlock:100,kind,version:kind}))];
 let marker=ethers.toBeHex(100,32),before='0x'+'0'.repeat(64),head=164;
 const implementation='0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
 const mainnet={getBlock:async()=>({hash}),getBlockNumber:async()=>head,
  getCode:async(_address:string,at:number)=>at===99?'0x':'0x6000',
  getStorage:async(_address:string,_slot:string,at:number)=>at===99?before:marker,
  send:async(method:string,params:unknown[])=>{
   if(method==='eth_chainId')return '0x57c';
   if(method==='eth_getBlockByNumber')return params[0]==='0x0'?{hash:profile.genesisHash,stateRoot:profile.genesisStateRoot}:{hash:profile.baseline.hash,stateRoot:profile.baseline.stateRoot};
   if(method==='eth_getCode')return '0x6000';
   if(method==='eth_getStorageAt'&&params[1]===implementation)return ethers.zeroPadValue(params[0]===profile.legacyStakingProxy?profile.runtimePins.legacyImplementation.address:profile.runtimePins.stakingV2Implementation.address,32).toLowerCase();
   throw Error('Unexpected method '+method);
  }};
 const options={profile,confirmations:64};
 assert.equal(await verifyIndexingBoundary(mainnet,100,hash,registry,null,options),100);
 marker=ethers.toBeHex(101,32);await assert.rejects(verifyIndexingBoundary(mainnet,100,hash,registry,null,options),/activation marker/i);marker=ethers.toBeHex(100,32);
 before=marker;await assert.rejects(verifyIndexingBoundary(mainnet,100,hash,registry,null,options),/before.*activation/i);before='0x'+'0'.repeat(64);
 head=163;await assert.rejects(verifyIndexingBoundary(mainnet,100,hash,registry,null,options),/confirm/i);head=164;
 await assert.rejects(verifyIndexingBoundary(mainnet,100,hash,registry,null,{...options,confirmations:1}),/confirm/i);
 await assert.rejects(verifyIndexingBoundary(mainnet,100,hash,[{...registry[0],toBlock:99},...registry.slice(1)],null,options),/legacy/i);
 await assert.rejects(verifyIndexingBoundary(mainnet,100,hash,registry.map(x=>x.kind==='governanceHub'?{...x,address}:x),null,options),/registry/i);
});
test('a retained canonical deployment checkpoint permits restart after trie pruning, not an unverified fresh start',async()=>{
 const pruned={...provider,getCode:async()=>{throw Error('missing trie node');}};
 await assert.rejects(verifyIndexingBoundary(pruned,100,hash,[{address,fromBlock:100}]),/trie/);
 assert.equal(await verifyIndexingBoundary(pruned,100,hash,[{address,fromBlock:100}],{number:100,hash}),100);
 await assert.rejects(verifyIndexingBoundary(pruned,100,hash,[{address,fromBlock:100}],{number:101,hash}),/checkpoint/);
 await assert.rejects(verifyIndexingBoundary(pruned,100,hash,[{address,fromBlock:100}],{number:100,hash:`0x${'b'.repeat(64)}`}),/checkpoint/);
 await assert.rejects(verifyIndexingBoundary({...pruned,getBlock:async()=>({hash:`0x${'b'.repeat(64)}`})},100,hash,[{address,fromBlock:100}],{number:100,hash}),/hash/);
});
