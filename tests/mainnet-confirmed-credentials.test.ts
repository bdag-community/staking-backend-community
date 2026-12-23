import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { ContractRegistry, eventAbiFor } from '../src/contracts/contract-registry';
import { GovernanceReader } from '../src/services/governance-reader';
import { parseEpochRelease } from '../src/services/epoch-release';
import clockAbi from '../src/contracts/generated/VersionedChainTallyReader.json';

const fresh = () => BigInt(Math.floor(Date.now()/1000));
const tip = 35_951_245;
const wallet = ethers.getAddress('0x' + 'aa'.repeat(20));
const hash = (n:number) => ethers.id('header:'+n);
const abi = new ethers.Interface(eventAbiFor('stakingCredential'));
const staking = new ethers.Interface(eventAbiFor('staking'));
const clock = new ethers.Interface(clockAbi);

function fixture() {
 const profile = JSON.parse(readFileSync(new URL('./fixtures/mainnet-profile.fixture.json',import.meta.url),'utf8'));
 profile.epochClock.codeHash = profile.runtimePins.reader.codeHash = ethers.keccak256('0x6000');
 const release = parseEpochRelease(profile, 1404);
 const registry = new ContractRegistry([
  { kind:'stakingCredential', version:'sc', fromBlock:32_116_701, address:profile.contracts.stakingCredential },
  { kind:'miningCredential', version:'mc', fromBlock:32_116_701, address:profile.contracts.miningCredential },
  { kind:'staking', version:'v1', fromBlock:0, address:profile.legacyStakingProxy },
  { kind:'staking', version:'v2', fromBlock:32_116_701, address:profile.stakingProxy },
 ]);
 const state = {
  indexedPools:[wallet], registered:[wallet], delegatedTo:wallet, delegate:false, minted:0n,
  latest:0, finalTip:tip+5, indexed:tip-120, code:'0x6000', latestCode:'0x6000', epoch:45, receipt:0n,
  now:fresh(), skew:0n, pools:[wallet], ready:true, reorg:0, confirmations:64,
  fixed:[] as number[], ends:[] as number[], chain:1404, release,
 };
 const provider = {
  send: async (method:string, params:any[])=>{
   if(method==='eth_chainId') return ethers.toQuantity(state.chain);
   if(method==='eth_getBlockByNumber'){
    const n=params[0]==='latest' ? (state.latest++?state.finalTip:tip) : Number(params[0]);
    if(n===0)return {number:'0x0', hash:profile.genesisHash, stateRoot:profile.genesisStateRoot};
    if(n===profile.baseline.number)return profile.baseline;
    // Simulate a normal unstable tip, independently of a true anchor reorg.
    const changed = n===tip && params[0]!=='latest' || n===state.reorg && state.ends.length>0;
    return {number:ethers.toQuantity(n),hash:changed?ethers.id('fork'):hash(n), timestamp:ethers.toQuantity(state.now+state.skew-BigInt(Math.max(0,tip-n)))};
   }
   if(method==='eth_getCode'){if(params[1]==='latest') return state.latestCode;state.fixed.push(Number(params[1]));return state.code;}
   if(method==='eth_getLogs'){state.ends.push(Number(params[0].toBlock));return [];}
   assert.equal(method,'eth_call');
   const live=params[1]==='latest';
   if(!live)state.fixed.push(Number(params[1]));
   const to=params[0].to.toLowerCase();
   if(to===profile.epochClock.reader.toLowerCase()){
    const tx=clock.parseTransaction(params[0])!;
    return clock.encodeFunctionResult(tx.fragment,tx.name==='clockSource'?[profile.legacyStakingProxy]:[[45n,1n,state.now-10000n,state.now+594800n,604800n]]);
   }
   if(to===profile.stakingProxy.toLowerCase())return staking.encodeFunctionResult('poolTotalShares',[0n]);
   const tx=abi.parseTransaction(params[0])!;
   const byMethod:any={currentEpoch:live?state.epoch:45n,votingReady:live?state.ready:true,poolsOf:live?state.pools:state.registered,
      delegateAt:state.delegatedTo,rawWeightOf:5n,getVotes:state.delegatedTo===wallet?5n:0n,totalSupplyAt:10n,balanceOf:live?state.receipt:state.minted,
      isDelegate:state.delegate,epochDuration:604800n,genesisTime:state.now-10000n-45n*604800n};
   return abi.encodeFunctionResult(tx.fragment,[byMethod[tx.name]]);
  },
 };
 const get=(bindings=registry)=>{
  const reader=new GovernanceReader(provider as any,bindings,1404,profile.genesisHash,async()=>state.release);
  return reader.credentialsWithSources(wallet,{blockNumber:state.indexed,blockHash:hash(state.indexed),pools:state.indexedPools},state.confirmations);
 };
 return {get,state,provider,registry};
}

test('Credential values and both log tails use one confirmed block despite an unstable tip',async()=>{
 for (const depth of [64,80]){
  const {get,state}=fixture();
  state.confirmations=depth;
  const result=await get();
  assert.equal(result.blockNumber,tip-depth);
  assert.equal(result.blockHash,hash(tip-depth));
  assert.equal(result.activeVotingEpoch,45);
  assert.equal(result.staking.status,'ready');
  assert.equal(result.mining.status,'ready');
  assert.deepEqual(state.ends,[tip-depth,tip-depth]);
  assert.ok(state.fixed.length>20 && state.fixed.every(n=>n===tip-depth));
  assert.equal(state.latest,2);
 }
});

test('Confirmation depth never expands the 256-block live gap and must be maintained through completion',async()=>{
 for(const change of [{indexed:tip-257},{indexed:tip-252},{indexed:tip-63},{confirmations:63},{finalTip:tip-1},{skew:-60n},{skew:16n}]){
  const {get,state}=fixture();
  Object.assign(state,change);
  await assert.rejects(get(),/caught up|stale|confirmations/);
 }
});

test('Confirmed credentials reject chain, release, reader or canonical evidence changes',async()=>{
 for(const change of [{chain:1043},{release:null},{code:'0x60'},{latestCode:'0x60'},{reorg:tip-64},{reorg:tip-120}]){
  const {get,state}=fixture();
  Object.assign(state,change);
  await assert.rejects(get(),/identity|release|runtime|changed/);
 }
});

test('A changed epoch, new receipt, registration or lost readiness cannot authorize stale actions',async()=>{
 for(const change of [{epoch:46},{receipt:5n},{pools:[]},{ready:false}]){
  const {get,state}=fixture();
  Object.assign(state,change);
  await assert.rejects(get(),/changed/);
 }
});

test('A pool registered after the anchor or a partial new claim invalidates the read', async () => {
 for (const change of [{pools:[wallet, ethers.getAddress('0x'+'bb'.repeat(20))]}, {receipt:2n}]) {
  const {get,state} = fixture();
  Object.assign(state, change);
  await assert.rejects(get(), /changed/);
 }
});

test('The combined pool limit applies after deduplication', async () => {
 const {get,state} = fixture();
 state.indexedPools = Array.from({length:200}, (_, i) => ethers.getAddress(ethers.toBeHex(i+1,20)));
 await assert.rejects(get(), /pool count/);
 state.indexedPools[0] = wallet;
 const result = await get();
 assert.equal(result.staking.pools.length,200);
});

test('Confirmed receipt eligibility remains separate from delegation', async () => {
 for (const target of [wallet, ethers.getAddress('0x'+'bb'.repeat(20))]) {
  const {get,state} = fixture();
  state.delegatedTo = target;
  state.delegate = target === wallet;
  state.receipt = state.minted = 2n;
  const {staking} = await get();
  assert.equal(staking.status,'ready');
  if (staking.status !== 'ready') throw new Error('Expected an active credential');
  assert.equal(staking.delegated,target !== wallet);
  assert.equal(staking.isDelegate,target === wallet);
  assert.equal(staking.votes,target === wallet ? '5' : '0');
  assert.equal(staking.rawWeight,'5');
  assert.equal(staking.receipt.claimableWeight,'3');
 }
});

test('Confirmed discovery batches fixed inputs once, then both archive tails, then fresh checks', async () => {
 const {get, state, provider} = fixture();
 const send = provider.send;
 const waves: string[][] = [];
 let pending: string[] | undefined;
 const pools = [ethers.getAddress('0x'+'cc'.repeat(20)), ethers.getAddress('0x'+'bb'.repeat(20))];
 provider.send = async (method, params) => {
  // Record requests dispatched together without timers or a transport.
  if (!pending) {
   pending = [];
   waves.push(pending);
   queueMicrotask(() => { pending = undefined; });
  }
  let name = method;
  if (method === 'eth_getBlockByNumber' && Number(params[0]) === state.indexed) name = 'boundary';
  if (method === 'eth_call') {
   const call = abi.parseTransaction(params[0]) ?? staking.parseTransaction(params[0]);
   if (call) name = (params[1] === 'latest' ? 'live:' : '') + call.name;
  }
  pending.push(name);
  const result = await send(method, params);
  if (method !== 'eth_getLogs') return result;
  const index = params[0].address === state.release!.mainnetProfile!.stakingProxy.toLowerCase() ? 1 : 0;
  const event = staking.encodeEventLog('Staked',[wallet,1n,pools[index]]);
  return [{ ...event, address:params[0].address, blockNumber:params[0].toBlock }];
 };
 const result = await get();
 assert.equal(waves.length,9);
 assert.equal(waves.flat().length,49);
 const start = waves.findIndex(w => w.includes('boundary'));
 assert.deepEqual(waves[start].slice().sort(), ['boundary','poolTotalShares','currentEpoch','currentEpoch','votingReady','votingReady','poolsOf'].sort());
 assert.deepEqual(waves[start+1], ['eth_getLogs','eth_getLogs']);
 assert.deepEqual(waves[start+2], ['delegateAt','delegateAt']);
 assert.equal(waves.flat().filter(name=>name==='currentEpoch').length,2);
 assert.equal(waves.flat().filter(name=>name==='live:currentEpoch').length,2);
 assert.equal(waves.flat().filter(name=>name==='live:poolsOf').length,1);
 assert.equal(result.staking.status,'ready');
 if (result.staking.status === 'ready') assert.deepEqual(result.staking.pools,[wallet,...pools].map(p=>p.toLowerCase()).sort());
});

test('Wrong or ambiguous roles and extra staking tails fail before wallet reads', async () => {
 for (const change of ['mc','sc','v1','v2','duplicate','extra','missing','wrong-abi']) {
  const {get, state, provider, registry} = fixture();
  const defs = registry.toJSON();
  const other = '0x'+'bb'.repeat(20);
  if (change === 'duplicate' || change === 'extra') {
   defs.push({ ...defs.find(d=>d.version===(change==='extra'?'v2':'mc'))!, version:'unexpected', address:other });
  } else if (change === 'missing') defs.splice(defs.findIndex(d=>d.version==='sc'),1);
  else if (change === 'wrong-abi') defs.find(d=>d.version==='v1')!.version='wrong';
  else defs.find(d=>d.version===change)!.address=other;
  const send = provider.send;
  let walletReads = 0;
  provider.send = async (method, params) => {
   if (method === 'eth_call' && params[0].to !== state.release!.reader) walletReads++;
   return send(method,params);
  };
  await assert.rejects(get(new ContractRegistry(defs)), /binding/i);
  assert.equal(walletReads,0);
  assert.deepEqual(state.ends,[]);
 }
});

test('Bad initial boundary blocks archive scans and either malformed tail fails closed', async () => {
 for (const fail of ['boundary','v1','v2']) {
  const {get, state, provider, registry} = fixture();
  const send = provider.send;
  provider.send = async (method, params) => {
   const result = await send(method,params);
   if (fail === 'boundary' && method === 'eth_getBlockByNumber' && Number(params[0]) === state.indexed)
    return {...result,hash:hash(1)};
   if (method === 'eth_getLogs' && params[0].address === registry.contracts.find(d=>d.version===fail)!.address)
    return [{removed:true}];
   return result;
  };
  await assert.rejects(get(), /boundary changed|event evidence/);
  assert.equal(state.ends.length,fail === 'boundary' ? 0 : 2);
 }
});
