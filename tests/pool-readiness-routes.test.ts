import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';

test('real pool routes fail closed on incomplete Mainnet indexing while direct contract reads remain available',async(t)=>{
  const profilePath=fileURLToPath(new URL('./fixtures/mainnet-profile.fixture.json',import.meta.url));
  const raw=readFileSync(profilePath),profile=JSON.parse(raw.toString());
  Object.assign(process.env,{NETWORK_ID:'1404',RPC_URL:'http://127.0.0.1:1',STAKING_CONTRACT_ADDRESS:profile.stakingProxy,
    EXPECTED_GENESIS_HASH:profile.genesisHash,GOVERNANCE_FIXTURE_MANIFEST_PATH:profilePath,
    GOVERNANCE_FIXTURE_MANIFEST_HASH:createHash('sha256').update(raw).digest('hex'),INDEXER_HISTORY_SCOPE:'mainnet-activation',
    INDEXER_START_BLOCK:'100',INDEXER_CONFIRMATIONS:'64',DB_HOST:'127.0.0.1',DB_PORT:'1',DB_NAME:'unused',DB_USER:'unused',DB_PASS:'unused'});
  const [{default:app},{default:blockchain},{default:repository},{default:governanceRepository},{default:apy},models,{default:config},{default:staking},{default:logger}]=await Promise.all([
    import('../src/app'),import('../src/services/blockchain.service'),import('../src/repositories/staking.repository'),
    import('../src/repositories/governance.repository'),import('../src/services/apy.service'),import('../src/models/index.model'),
    import('../src/config/app.config'),import('../src/services/staking.service'),import('../src/helpers/logger.helper'),
  ]);
  const hash='0x'+'ab'.repeat(32);
  let ready=false;
  let failure: 'rpc'|'database'|'watermark'|null=null;
  const provider={send:async(method:string,args:unknown[])=>{
    if(failure==='rpc')throw new Error('upstream transport failed with private endpoint details');
    if(method==='eth_chainId')return '0x57c';
    if(method==='eth_getBlockByNumber')return args[0]==='0x0'?{hash:profile.genesisHash,stateRoot:profile.genesisStateRoot}:profile.baseline;
    throw Error('Unexpected identity read');
  },getBlock:async(block:number|string)=>block===0?{hash:profile.genesisHash}:{number:block==='latest'?300:block,hash:failure==='watermark'&&block===236?'0x'+'cd'.repeat(32):hash,timestamp:1}};
  t.mock.method(logger,'error',()=>undefined);
  t.mock.method(logger,'info',()=>undefined);
  t.mock.method(blockchain,'getProvider',()=>provider);
  t.mock.method(models.sequelize,'transaction',async(_options:unknown,fn:(tx:unknown)=>unknown)=>{
    if(failure==='database')throw new Error('database connection failed with private endpoint details');
    return fn({});
  });
  t.mock.method(models.IndexerState,'findByPk',async(key:string)=>ready&&key==='last_indexed_block'?{lastBlock:236}:null);
  t.mock.method(models.IndexedBlock,'findByPk',async()=>({blockNumber:236,blockHash:hash}));
  t.mock.method(repository,'getAllPools',async()=>[]);
  t.mock.method(repository,'countPools',async()=>0);
  t.mock.method(repository,'findPoolByAddress',async()=>null);
  t.mock.method(governanceRepository,'getPoolTerms',async()=>null);
  for(const method of ['getPoolTotalStaked','getPoolTotalAssets','getPoolTotalShares','getPoolTotalStakers','getPoolStakerYield','getPoolStakerAmount'] as const)t.mock.method(blockchain,method,async()=>0n);
  t.mock.method(blockchain,'getLatestBlock',async()=>({number:300,timestamp:1}));
  t.mock.method(apy,'getGlobalTally',async()=>0n);
  t.mock.method(apy,'getMinerSplit',async()=>0n);
  const server=createServer(app);await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    const address=server.address();assert.ok(address&&typeof address!=='string');
    const base=`http://127.0.0.1:${address.port}/api/v1`,pool='0x0000000000000000000000000000000000000011';
    const paths=['/pools','/pools/active','/pools?status=active','/topPools',`/pool/${pool}`,`/pools/${pool}/figures`];
    const responses=await Promise.all(paths.map(async path=>({path,response:await fetch(base+path)})));
    assert.deepEqual(responses.map(({path,response})=>[path,response.status]),paths.map(path=>[path,503]));
    for(const {response} of responses)assert.equal((await response.json() as {success:boolean}).success,false);
    // Cached aggregate figures may not outlive Mainnet readiness.
    (staking as unknown as {globalStatsCache:unknown}).globalStatsCache={data:{totalPoolsCount:10},timestamp:Date.now()};
    assert.equal((await fetch(base+'/global-stats')).status,503);
    assert.equal((await fetch(base+`/staker/${pool}/pool/${pool}`)).status,200);
    ready=true;
    assert.equal((await fetch(base+'/pools')).status,200);
    assert.equal((await fetch(base+'/topPools')).status,200);
    for(const mode of ['rpc','database','watermark'] as const){
      failure=mode;
      for(const path of ['/topPools','/indexing/status']){
        const response=await fetch(base+path),body=await response.json() as {success:boolean;message:string};
        assert.equal(response.status,503,mode+' '+path);
        assert.equal(body.success,false);
        assert.equal(body.message,'Mainnet staking index verification is temporarily unavailable. Please try again shortly.');
      }
    }
    failure=null;
    const originalDigest=config.GOVERNANCE_FIXTURE_MANIFEST_HASH;
    config.GOVERNANCE_FIXTURE_MANIFEST_HASH='0'.repeat(64);
    const unavailable=await fetch(base+'/indexing/status');
    assert.equal(unavailable.status,503);
    assert.equal((await unavailable.json() as {message:string}).message,'Epoch release digest mismatch');
    config.GOVERNANCE_FIXTURE_MANIFEST_HASH=originalDigest;
    ready=false;config.NETWORK_ID='1043';
    assert.equal((await fetch(base+'/pools')).status,200);
    assert.equal((await fetch(base+'/topPools')).status,200);
  } finally {await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
});
