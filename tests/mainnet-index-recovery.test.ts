import { test, TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';

const base = 32_116_701;
const hash = (height: number) => ethers.id(String(height));
const header = (n: number) => ({ number: n, hash: hash(n), parentHash: hash(n - 1) });
const fork = (n: number) => ({ number:n, hash:hash(-n), parentHash:hash(n === base+1 ? base : -(n-1)) });

async function fixture(t: TestContext) {
  Object.assign(process.env, {
    NETWORK_ID: '1404', RPC_URL: 'http://127.0.0.1:1', INDEXER_HISTORY_SCOPE: 'mainnet-activation',
    INDEXER_START_BLOCK: String(base), INDEXER_CONFIRMATIONS: '64', INDEXER_BATCH_SIZE: '500',
    STAKING_CONTRACT_ADDRESS: '0x1000000000000000000000000000000000000020',
    DB_HOST:'127.0.0.1', DB_PORT:'1', DB_NAME:'unused', DB_USER:'unused', DB_PASS:'unused',
  });
  const [{default:worker},{default:repo},{default:staking},{default:logger}] = await Promise.all([
    import('../src/workers/indexer.worker'), import('../src/repositories/governance.repository'),
    import('../src/repositories/staking.repository'), import('../src/helpers/logger.helper'),
  ]);
  const state = { storedTip:hash(base+2), confirm:base+2, restored: [] as number[], ids:0, reads:[] as number[],
    rpc: (n:number):ReturnType<typeof header> | null => header(n) };
  const w = worker as unknown as {boundary:number; provider:ethers.JsonRpcProvider; reconcileCanonicalHistory():Promise<boolean>;
    verifyIdentity():Promise<void>; confirmedHead():Promise<number>; collectRange(from:number,to:number):Promise<unknown>;
    persistRange(range:unknown):Promise<void>; pollNewBlocks():Promise<void>};
  w.boundary = base;
  t.mock.method(logger,'warn',()=>{});
  t.mock.method(logger,'info',()=>{});
  t.mock.method(w,'verifyIdentity',async()=>{state.ids++;});
  t.mock.method(w,'confirmedHead',async()=>state.confirm);
  t.mock.method(repo,'recentBlocks',async()=>[base+2,base+1,base].map(n=>({blockNumber:n,blockHash:n===base+2?state.storedTip:hash(n)})));
  t.mock.method(repo,'rollbackAbove',async(n:number)=>{state.restored.push(n);});
  t.mock.method(w.provider,'getBlock',async(n:number)=>{state.reads.push(n);return state.rpc(n);});
  return {state,w,worker,staking};
}

test('Missing, invalid, wrong-height and discontinuous headers cannot initiate Mainnet recovery', async t=>{
  const {state,w}=await fixture(t);
  state.storedTip=ethers.ZeroHash;
  await assert.rejects(w.reconcileCanonicalHistory(), /stored canonical/);
  state.storedTip=hash(base+2);
  for (const bad of [null,header(base+3),{...fork(base+2),hash:'0x01'}, {...fork(base+2),parentHash:hash(10)}]) {
    state.rpc=n=>n===base+2 ? bad : header(n);
    await assert.rejects(w.reconcileCanonicalHistory());
  }
  state.rpc=n=>n===base+2 ? fork(n) : n===base+1 ? null : header(n);
  await assert.rejects(w.reconcileCanonicalHistory());
  assert.deepEqual(state.restored,[]);
});

test('A real contiguous replacement must still be confirmed, pinned and stable on a fresh read',async t=>{
  const {state,w}=await fixture(t);
  assert.equal(await w.reconcileCanonicalHistory(),false);
  state.rpc=n=>n===base?header(n):fork(n);
  state.confirm=base+1;
  await assert.rejects(w.reconcileCanonicalHistory());
  state.confirm=base+2;
  let tips=0;
  state.rpc=n=>n===base || (n===base+2 && ++tips>1)?header(n):fork(n);
  await assert.rejects(w.reconcileCanonicalHistory());
  assert.deepEqual(state.restored,[]);
  state.ids=0;
  state.rpc=n=>n===base?header(n):fork(n);
  assert.equal(await w.reconcileCanonicalHistory(),true);
  assert.equal(state.ids,1);
  assert.deepEqual(state.restored,[base]);
});

test('Mainnet startup enters regular reconciliation after its first confirmed target even on a moving chain',async t=>{
  const {w,worker,staking}=await fixture(t);
  const commits: number[][]=[];
  let heads=0,polls=0;
  t.mock.method(staking,'getLatestIndexedBlock',async()=>base+2);
  t.mock.method(w,'confirmedHead',async()=>base+Math.min(++heads*6,30));
  t.mock.method(w,'collectRange',async(a:number,b:number)=>[a,b]);
  t.mock.method(w,'persistRange',async(range:number[])=>{commits.push(range);});
  t.mock.method(w,'pollNewBlocks',async()=>{polls++;});
  await worker.indexPastBlocks(base+3);
  assert.deepEqual(commits,[[base+3,base+6]]);
  assert.equal(polls,1);
});
