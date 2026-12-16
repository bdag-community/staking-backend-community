import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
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
    await t.test('resamples a moving head once and rechecks the database and network on each attempt', async sub => {
      let attempts = 0, watermarks = 0, identities = 0;
      const original = provider.getBlock;
      const send = provider.send;
      sub.mock.method(provider, 'send', async (method:string, args:unknown[]) => {
        if (method === 'eth_chainId') identities++;
        return send(method,args);
      });
      let mode: 'reorg' | 'behind' | 'persistent' | 'broken' = 'reorg';
      sub.mock.method(provider, 'getBlock', async (block:number|string) => {
        if (block === 236) {
          watermarks++;
          if (mode === 'broken') return null;
        }
        if (block === 'latest') {
          attempts++;
          if (mode === 'behind' && attempts === 1) return { number:299, hash, timestamp:1 };
        }
        if (block === 300 && (mode === 'persistent' || (mode === 'reorg' && attempts === 1))) return null;
        return original(block);
      });
      for (const scenario of ['reorg','behind','persistent','broken'] as const) {
        mode = scenario;
        attempts = watermarks = identities = 0;
        const response = await fetch(base + '/indexing/status');
        assert.equal(response.status, mode === 'broken' || mode === 'persistent' ? 503 : 200, mode);
        assert.equal(watermarks, mode === 'broken' ? 1 : 2);
        assert.equal(identities, watermarks * 2);
      }
    });
    await t.test('concurrent global refreshes share bounded work and failed reads are never cached', async sub => {
      const pools = Array.from({length: 64}, (_, i) => ({address: '0x' + (i + 1).toString(16).padStart(40,'0')}));
      sub.mock.method(repository, 'getAllPools', async () => pools);
      sub.mock.method(repository, 'countPools', async () => pools.length);
      sub.mock.method(blockchain, 'getEpochStatus', async () => ({currentEpoch: 1}));
      let reads = 0, active = 0, peak = 0, fail = true;
      sub.mock.method(blockchain, 'getPoolTotalStaked', async (address: string) => {
        ++reads;
        peak = Math.max(peak, ++active);
        await setImmediate();
        --active;
        if (fail && address === pools.at(-1)!.address) throw Error('private provider failure');
        return 10n ** 18n;
      });
      (staking as unknown as {globalStatsCache:unknown}).globalStatsCache = null;
      const half = await fetch(base + '/global-stats');
      assert.equal(half.status, 503);
      assert.doesNotMatch(await half.text(), /private provider/);
      fail = false;
      reads = peak = 0;
      const results = await Promise.all([staking.getGlobalStats(), staking.getGlobalStats()]);
      for (const result of results) assert.equal(result.totalStaked, '64.0');
      assert.equal(reads, pools.length);
      assert.ok(peak > 0 && peak <= 6, 'unexpected parallel reads: ' + peak);
      ready = false;
      assert.equal((await fetch(base + '/global-stats')).status, 503);
      ready = true;
    });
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
