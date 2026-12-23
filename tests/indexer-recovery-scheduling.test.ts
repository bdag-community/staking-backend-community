import test, { TestContext } from 'node:test';
import assert from 'node:assert/strict';

async function fixture(t:TestContext) {
  Object.assign(process.env, {
    NETWORK_ID:'1404', RPC_URL:'http://127.0.0.1:1', INDEXER_HISTORY_SCOPE:'mainnet-activation',
    INDEXER_START_BLOCK:'32116701', INDEXER_CONFIRMATIONS:'64', INDEXER_BATCH_SIZE:'500',
    STAKING_CONTRACT_ADDRESS:'0x1000000000000000000000000000000000000020', STAKING_CONTRACTS_JSON:'',
    DB_HOST:'127.0.0.1', DB_PORT:'1', DB_NAME:'unused', DB_USER:'unused', DB_PASS:'unused',
  });
  const [{default:instance},{default:repo},{default:recovery},{default:visibility},{default:logger}] = await Promise.all([
    import('../src/workers/indexer.worker'), import('../src/repositories/staking.repository'),
    import('../src/services/transactionRecovery.service'), import('../src/services/visibility.service'),
    import('../src/helpers/logger.helper'),
  ]);
  const worker = instance as any;
  const records=Array.from({length:108},(_,i)=>({
    txHash:'0x'+i.toString(16).padStart(64,'0'),
    stakerAddress:'0x'+(Math.floor(i/6)+1).toString(16).padStart(40,'0'),
    nonce:[0,1,2,4,5,6][i%6], status:'pending', action:'stake',
    firstSeenAt:i%4===0?new Date():new Date(0), repairStatus:i===0?'submitted':null,
  }));
  const state={
    now:0, watermark:32_116_701, queries:0, identities:0, polls:[] as number[], pollLag:[] as number[],
    writes:[] as unknown[], work:[] as string[], attempts:[] as string[], visibility:[] as unknown[],
    interrupted:'', nonceMs:50, txMs:430, blockMs:7000, inWrite:false, nonces:0, warnings:0,
  };
  const mock=(o:any,name:string,fn:(...args:any[])=>any)=>t.mock.method(o,name,fn);
  mock(logger,'info',()=>{});
  mock(logger,'warn',()=>{state.warnings++});
  mock(worker,'verifyIdentity',async()=>{
    assert.equal(state.inWrite,false);
    if(state.interrupted==='identity' && state.identities===1) throw Error('wrong chain');
    state.identities++;
  });
  mock(worker,'reconcileCanonicalHistory',async()=>{
    assert.equal(state.identities,state.polls.length+1);
    return state.interrupted==='reorg' && state.identities===2;
  });
  mock(repo,'getLatestIndexedBlock',async()=>state.watermark);
  mock(worker,'confirmedHead',async()=>{
    const head=32_116_702+Math.floor(state.now/500);
    state.polls.push(state.now);
    state.pollLag.push(head-state.watermark);
    return head;
  });
  mock(worker,'collectRange',async(from:number,to:number)=>{
    assert.equal(from,state.watermark+1);
    assert.equal(to,32_116_702+Math.floor(state.now/500));
    state.now+=state.blockMs;
    return to;
  });
  mock(worker,'persistRange',async(to:number)=>{
    if(state.interrupted==='persist' && state.identities===2) throw Error('commit failure');
    state.watermark=to;
  });
  mock(repo,'getOpenUnresolvedTransactions', async()=>{state.queries++;return records;});
  mock(worker.provider,'getTransactionCount',async(_account:string,tag:string)=>{
    state.now+=state.nonceMs;
    state.nonces++;
    return tag==='latest'?0:3;
  });
  mock(recovery,'refreshSubmittedRepair',async(tx:any)=>{
    state.work.push(tx.txHash);
    return tx.repairStatus==='submitted';
  });
  mock(worker.provider,'getTransactionReceipt', async(hash:string)=>{
    state.now+=state.txMs;
    const id=Number(hash);
    return id%11===0 ? {status:id%22===0?0:1,blockNumber:123} : null;
  });
  mock(worker.provider,'getTransaction',async(hash:string)=>{
    state.now+=state.txMs;
    return Number(hash)%2===0?null:{};
  });
  mock(repo,'updateUnresolvedTransaction',async(id:string,{lastCheckedAt,...value}:any)=>{
    state.inWrite=true;
    assert.ok(lastCheckedAt instanceof Date);
    state.writes.push({id,...value});
    await Promise.resolve();
    state.inWrite=false;
  });
  mock(recovery,'scheduleNonceRepairCheck',(tx:any)=>state.attempts.push(tx.txHash));
  mock(visibility,'recordTransactionStatus',async(value:any)=>state.visibility.push(value));
  return {
    state, run:()=>worker.pollOnce(()=>state.now),
    fullHistory:async()=>{
      const options=worker.options;
      worker.options={...options,scope:'full-history'};
      try {await worker.pollOnce(()=>state.now);} finally {worker.options=options;}
    },
    legacy:async()=>{await worker.pollConfirmedBlocks();await worker.indexUnresolvedTransactions();},
    reset(){Object.assign(state,{now:0,watermark:32_116_701,queries:0,identities:0,polls:[],pollLag:[],writes:[],work:[],attempts:[],visibility:[],warnings:0,nonces:0})},
  };
}

test('A 108-record recovery sweep yields to fully verified block polls without changing outcomes or fan-out', async t=>{
  const {state,legacy,reset,run}=await fixture(t);
  await legacy();
  const before=structuredClone(state);
  reset();
  await run();
  assert.equal(before.polls.length,1);
  assert.equal(state.queries,1);
  assert.equal(state.work.length,108);
  assert.equal(state.writes.length,107);
  for(const key of ['work','attempts','visibility','writes','nonces'] as const)assert.deepEqual(state[key],before[key]);
  assert.equal(state.warnings,0);
  assert.equal(state.identities,state.polls.length);
  assert.ok(state.polls.length>=8);
  assert.ok(Math.max(...state.pollLag)<=36);
  t.diagnostic(JSON.stringify({beforeMs:before.now,afterMs:state.now,polls:state.polls,lag:state.pollLag}));
});

test('An overdue check in nonce discovery does not split a wallet group',async t=>{
  const {state,run}=await fixture(t);
  state.nonceMs=1750;
  state.txMs=0;
  await run();
  assert.equal(state.polls[1],17500);
  assert.equal(state.nonces,36);
  assert.equal(state.queries,1);
  assert.equal(state.work.length,108);
});

for(const reason of ['identity','reorg','persist']){
 test('A mid-sweep '+reason+' failure stops recovery before another transaction and reloads on next poll',async t=>{
  const {state,run}=await fixture(t);
  state.interrupted=reason;
  await assert.rejects(run(),/wrong chain|Canonical history changed|commit failure/);
  assert.equal(state.warnings,0);
  assert.ok(state.work.length>1&&state.work.length<108);
  const first=state.work.length;
  state.interrupted='';
  await run();
  assert.equal(state.queries,2);
  assert.equal(state.work.length-first,108);
 });
}

test('Non-activation and short sweeps keep a single block poll and one recovery query',async t=>{
  const {state,run,fullHistory,reset}=await fixture(t);
  await fullHistory();
  assert.equal(state.identities,1);
  assert.equal(state.queries,1);
  assert.equal(state.work.length,108);
  reset();
  state.nonceMs=1;
  state.txMs=1;
  await run();
  assert.equal(state.identities,1);
  assert.equal(state.queries,1);
  assert.equal(state.work.length,108);
});
