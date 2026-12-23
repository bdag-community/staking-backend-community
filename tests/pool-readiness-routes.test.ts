import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { Interface, parseEther, zeroPadValue, type Filter } from 'ethers';
import { eventAbiFor } from '../src/contracts/contract-registry';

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
  const provider={getLogs:async (_filter:Filter)=>[],send:async(method:string,args:unknown[])=>{
    if(failure==='rpc')throw new Error('upstream transport failed with private endpoint details');
    if(method==='eth_chainId')return '0x57c';
    if(method==='eth_getBlockByNumber' && args[0]==='0x12c') return {number:args[0],hash};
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
    await t.test('resamples a moving head and rechecks the database and network on each attempt', async sub => {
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
        assert.equal(watermarks, mode === 'broken' ? 1 : mode === 'persistent' ? 3 : 2);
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
    await t.test('only identical in-flight Mainnet pool pages share reads after readiness checks', async sub => {
      let reads = 0, fail = true;
      let pending = Promise.resolve();
      sub.mock.method(repository, 'getAllPools', async () => {
        reads++;
        await pending;
        if (fail) throw Error('lookup failed');
        return [];
      });
      // Hold the first page until all four independent readiness checks
      // finish. File I/O can span multiple event-loop turns.
      const pages = async () => {
        let release!: () => void;
        pending = new Promise<void>(resolve => { release = resolve; });
        const service = staking as unknown as { poolListReads: (...args: any[]) => unknown };
        const spy = sub.mock.method(service, 'poolListReads');
        const results = Promise.allSettled([
          staking.getPools(), staking.getPools(), staking.getPools(5),
          staking.getPools(10, undefined, undefined, 'abc'),
        ]);
        try {
          const deadline = performance.now() + 2000;
          while (spy.mock.callCount() < 4 && performance.now() < deadline) await setImmediate();
          assert.equal(spy.mock.callCount(), 4);
        } finally {
          release();
          spy.mock.restore();
        }
        return results;
      };
      assert.ok((await pages()).every(row => row.status === 'rejected'));
      assert.equal(reads, 3);
      fail = false;
      assert.ok((await pages()).every(row => row.status === 'fulfilled'));
      assert.equal(reads, 6);
      ready = false;
      await assert.rejects(staking.getPools(), /catching up/);
      assert.equal(reads, 6);
      ready = true;
      await staking.getPools();
      assert.equal(reads, 7);
    });
    await t.test('activity caches only confirmed historical wallet balances by wallet and block hash', async sub => {
      const otherWallet = '0x' + '35'.repeat(20);
      let blockHash: string | null = hash;
      let now = 100_000;
      sub.mock.method(performance, 'now', () => now);
      sub.mock.method(repository, 'getUserRecentActivity', async (wallet: string) => [{
        stakerAddress: wallet, blockNumber: 225, indexedBlockHash: blockHash,
        logIndex: 0, stakedBalanceAfterRaw: '100',
      }]);
      const fallback = sub.mock.method(blockchain, 'getNativeBalance', async () => 99n);
      let count = 0;
      const results = ['0x0','0x1','0x2',null,'0x3'];
      sub.mock.method(provider, 'send', async (method:string, args:unknown[]) => {
        assert.equal(method, 'eth_getBalance');
        assert.deepEqual(args[1], {blockHash,requireCanonical:true});
        return results[count++];
      });
      const read = async (wallet = '0x' + '34'.repeat(20)) => {
        const result = await staking.getRecentHistory(wallet);
        const row = result.activities[0];
        assert.equal('indexedBlockHash' in row, false);
        return row.balanceAfterRaw;
      };
      assert.deepEqual(await Promise.all([read(),read()]), ['0','0']);
      assert.equal(await read(), '0');
      assert.equal(count,1);
      assert.equal(await read(otherWallet), '1');
      blockHash = '0x' + '12'.repeat(32);
      assert.equal(await read(), '2');
      now += 15_001;
      assert.equal(await read(), null);
      assert.equal(await read(), '3');
      assert.equal(count, 5);
      assert.equal(fallback.mock.callCount(), 0);
      blockHash = null;
      assert.equal(await read(), '99');
      assert.equal(await read(), '99');
      assert.equal(fallback.mock.callCount(), 2);
    });
    await t.test('Mainnet wallet reads use the indexed boundary and recent staking logs', async sub => {
      const directory = Array.from({length: 64}, (_, i) => ({address: '0x' + (i + 1).toString(16).padStart(40,'0')}));
      const [indexed, recent, moved, exiting] = directory.map(row => row.address);
      const wallet = '0x' + '12'.repeat(20);
      const unit = parseEther('1');
      const iface = new Interface(eventAbiFor('staking', 'v2'));
      const event = (name: string, args: unknown[], blockNumber: number) => ({
        ...iface.encodeEventLog(iface.getEvent(name)!, args),
        address: profile.stakingProxy, blockNumber, blockHash: hash, removed: false,
      });
      const pending = [
        // Log amounts are discovery evidence. Only pinned contract reads give the balance.
        event('Staked', [wallet, 8n * unit, recent], 237),
        event('Redelegated', [wallet, 2n * unit, indexed, moved], 300),
      ];
      const claims = {totalClaimedRaw: String(4n * unit), rewardsClaimedRaw: String(unit), stakedFundsReclaimedRaw: String(3n * unit)};
      sub.mock.method(repository, 'getAllPools', async () => directory);
      sub.mock.method(repository, 'findUniquePoolsByStaker', async () => []);
      sub.mock.method(repository, 'getClaimedTotals', async () => claims);
      const sources = sub.mock.method(governanceRepository, 'stakingSourcePools', async () => ({
        blockNumber: 236, blockHash: hash, pools: [indexed, exiting],
      }));
      const logs = sub.mock.method(provider, 'getLogs', async () => pending);
      const unbonding = sub.mock.method(blockchain, 'getUnbondingRequests', async () => [
        {pool: exiting, amount: 5n * unit, isClaimed: false},
        {pool: exiting, amount: 7n * unit, isClaimed: true},
      ]);
      const principal = sub.mock.method(blockchain, 'getPoolStakerAmount', async (poolAddress: string) => {
        await setImmediate();
        if (poolAddress === recent) return 3n * unit;
        if (poolAddress === moved) return 2n * unit;
        return 0n;
      });
      const yields = sub.mock.method(blockchain, 'getPoolStakerYield', async (poolAddress: string) =>
        poolAddress === recent || poolAddress === moved ? unit / 2n : 0n);
      const estimates = sub.mock.method(apy, 'calculateApy', async () => ({totalStaked:'100', weeklyYield:'10'}));
      const request = (path: string) => fetch(base + '/staker/' + path + '/' + wallet);

      await sub.test('totals and rewards share pinned wallet reads without scanning unrelated pools', {timeout: 3000}, async child => {
        // Align the two independent readiness checks after asynchronous manifest reads.
        const readBlock = provider.getBlock;
        let heads = 0, release!: () => void;
        const bothReady = new Promise<void>(resolve => { release = resolve; });
        child.mock.method(provider, 'getBlock', async (block: number | string) => {
          if (block === 'latest') {
            if (++heads === 2) release();
            await bothReady;
          }
          return readBlock(block);
        });
        const [total, rewards] = await Promise.all([
          staking.getStakerTotalStaked(wallet), staking.getUserRewardsAcrossPools(wallet),
        ]);
        assert.equal(sources.mock.callCount(), 1);
        assert.equal(sources.mock.calls[0].arguments[0], wallet);
        assert.equal(logs.mock.callCount(), 1);
        const [filter] = logs.mock.calls[0].arguments;
        assert.equal(filter.address, profile.stakingProxy);
        assert.equal(filter.fromBlock, 237);
        assert.equal(filter.toBlock, 300);
        assert.equal(filter.topics?.[1], zeroPadValue(wallet, 32));
        for (const log of pending) assert.ok(filter.topics?.[0]?.includes(log.topics[0]));
        assert.deepEqual(unbonding.mock.calls.map(call => call.arguments), [[wallet, 300]]);
        const readPools = principal.mock.calls.map(call => call.arguments[0]).sort();
        assert.deepEqual(readPools, [indexed, recent, moved, exiting, wallet].sort());
        for (const call of [...principal.mock.calls, ...yields.mock.calls]) {
          assert.deepEqual(call.arguments.slice(1), [wallet, 300]);
        }
        assert.deepEqual(estimates.mock.calls.map(call => call.arguments[0]).sort(), [recent, moved]);
        assert.deepEqual(total.pools.filter(row => parseEther(row.amount) > 0n).map(row => row.poolAddress), [moved, recent]);
        assert.equal(total.totalStaked, '5.0');
        assert.equal(total.weeklyEarnings, '0.5');
        assert.equal(total.totalClaimedAmount, '4.0');
        assert.equal(total.totalUnbonding, '5.0');
        assert.deepEqual(total.pools.map(row => row.poolAddress).sort(), [recent, moved, exiting]);
        assert.equal(total.pools.find(row => row.poolAddress === exiting)?.unbondingAmount, '5.0');
        assert.equal(rewards.totalPendingRewards, '1.0');
        assert.deepEqual(rewards.pools.map(row => row.poolAddress).sort(), [recent, moved]);
      });

      const portfolio = () => fetch(base + '/portfolio/' + wallet);
      await sub.test('one portfolio response uses one head and one pass over candidate pools', async child => {
        const lastCount = logs.mock.callCount();
        const before = principal.mock.callCount();
        const beforeYield = yields.mock.callCount();
        const beforeEstimates = estimates.mock.callCount();
        const originalGet = provider.getBlock;
        const calls = child.mock.method(provider, 'getBlock', originalGet);
        const claimsRead = child.mock.method(repository, 'getClaimedTotals', async () => claims);
        const historyRead = child.mock.method(repository, 'getUserRecentActivity', async () =>
          Array.from({ length: 11 }, (_, i) => ({
            stakerAddress: wallet, blockNumber: 235 - i, logIndex: 0,
            stakedBalanceAfterRaw: String(unit), indexedBlockHash: null,
          })),
        );
        child.mock.method(blockchain, 'getNativeBalance', async () => 4n * unit);
        const response = await portfolio();
        assert.equal(response.status, 200);
        assert.match(response.headers.get('cache-control') ?? '', /private, no-store/);
        const { data } = await response.json();
        assert.equal(data.chainId, 1404);
        assert.equal(data.address, wallet);
        assert.equal(data.blockNumber, 300);
        assert.equal(data.blockHash, hash);
        assert.equal(data.indexedThroughBlock, 236);
        assert.ok(Number.isFinite(Date.parse(data.observedAt)));
        assert.equal(data.balances.totalStaked, '5.0');
        assert.equal(data.balances.totalClaimedAmount, '4.0');
        assert.equal(data.balances.totalUnbonding, '5.0');
        assert.equal(data.balances.weeklyEarnings, '0.5');
        assert.equal(data.rewards.totalPendingRewards, '1.0');
        assert.equal(data.history.activities.length, 10);
        assert.equal(data.history.activities[0].balanceAfter, '4.0');
        assert.equal(data.history.nextCursor, '226_0');
        assert.equal(calls.mock.calls.filter(c => c.arguments[0] === 'latest').length, 1);
        assert.equal(logs.mock.callCount() - lastCount, 1);
        assert.equal(principal.mock.callCount() - before, 5);
        assert.equal(yields.mock.callCount() - beforeYield, 2);
        assert.deepEqual(claimsRead.mock.calls[0].arguments, [wallet, 236]);
        assert.deepEqual(historyRead.mock.calls[0].arguments, [wallet, 11, null, 236]);
        assert.deepEqual(unbonding.mock.calls.at(-1)?.arguments, [wallet, 300]);
        for (const c of estimates.mock.calls.slice(beforeEstimates)) assert.equal(c.arguments[4], 300);
        for (const c of yields.mock.calls.slice(beforeYield)) assert.equal(c.arguments[2], 300);
      });

      await sub.test('readiness checks overlap and single-call pool reads fit one eight-item batch', async child => {
        const getBlock = provider.getBlock;
        let boundaryStarted = false, overlapped = false;
        child.mock.method(provider, 'getBlock', async (block: number | string) => {
          if (block === 236) boundaryStarted = true;
          if (block === 0) {
            await setImmediate();
            overlapped = boundaryStarted;
          }
          return getBlock(block);
        });
        child.mock.method(repository, 'getUserRecentActivity', async () => []);
        child.mock.method(governanceRepository, 'stakingSourcePools', async () => ({
          blockNumber: 236, blockHash: hash, pools: directory.slice(0, 9).map(row => row.address),
        }));
        const record = () => {
          let peak = 0, running = 0;
          return {
            peak: () => peak,
            call: async () => {
              peak = Math.max(peak, ++running);
              await setImmediate();
              --running;
              return unit;
            },
          };
        };
        const amounts = record(), pendingRewards = record(), projections = record();
        child.mock.method(blockchain, 'getPoolStakerAmount', amounts.call);
        child.mock.method(blockchain, 'getPoolStakerYield', pendingRewards.call);
        child.mock.method(apy, 'calculateApy', async () => {
          await projections.call();
          return {totalStaked: '100', weeklyYield: '10'};
        });
        const view = await staking.getPortfolio(wallet);
        assert.equal(view.balances.totalStaked, '10.0');
        assert.equal(view.rewards.totalPendingRewards, '10.0');
        assert.ok(overlapped, 'identity lookup was serialized with the boundary lookup');
        assert.equal(amounts.peak(), 8);
        assert.equal(pendingRewards.peak(), 8);
        assert.equal(projections.peak(), 8);
      });

      await sub.test('one bounded principal batch overlaps discovery without trusting unverified events', async child => {
        const candidates = directory.slice(4, 13).map(row => row.address);
        const reads: string[] = [];
        let duringDiscovery: string[] = [];
        child.mock.method(governanceRepository, 'stakingSourcePools', async () => ({
          blockNumber: 236, blockHash: hash, pools: candidates,
        }));
        child.mock.method(provider, 'getLogs', async () => {
          await setImmediate();
          duringDiscovery = [...reads];
          return [event('Redelegated', [wallet, unit, candidates[0], moved], 300)];
        });
        child.mock.method(blockchain, 'getPoolStakerAmount', async (pool: string, user: string, at: number) => {
          assert.equal(user, wallet);
          assert.equal(at, 300);
          reads.push(pool);
          return unit;
        });
        const total = await staking.getStakerTotalStaked(wallet);
        assert.deepEqual(duringDiscovery, candidates.slice(0, 8));
        assert.deepEqual(reads.sort(), [...candidates, moved, wallet].sort());
        // Both sides of the same event sort by descending address.
        assert.deepEqual(total.pools.filter(p => p.amount !== '0.0').map(p => p.poolAddress),
          [candidates[0], moved, ...candidates.slice(1), wallet]);
      });

      await sub.test('seven active pools start projections together at the verified height', async child => {
        const candidates = directory.slice(4, 11).map(row => row.address);
        child.mock.method(governanceRepository, 'stakingSourcePools', async () => ({
          blockNumber: 236, blockHash: hash, pools: candidates,
        }));
        child.mock.method(provider, 'getLogs', async () => []);
        child.mock.method(blockchain, 'getPoolStakerAmount', async (address: string) => address === wallet ? 0n : unit);
        const blocks = child.mock.method(provider, 'getBlock', provider.getBlock);
        let peak = 0, active = 0;
        child.mock.method(apy, 'calculateApy', async (_pool: string, block: {number: number}) => {
          assert.equal(block.number, 300);
          peak = Math.max(peak, ++active);
          await setImmediate();
          --active;
          return {totalStaked: '100', weeklyYield: '10'};
        });
        const total = await staking.getStakerTotalStaked(wallet);
        assert.equal(peak, 7);
        assert.equal(blocks.mock.calls.filter(c => c.arguments[0] === 300).length, 1);
        assert.equal(total.totalStaked, '7.0');
        assert.equal(total.weeklyEarnings, '0.7');
      });

      await sub.test('shared projection reads overlap known pools and stay optional for empty positions', async child => {
        child.mock.method(repository, 'getUserRecentActivity', async () => []);
        let funded = true, overlap = false, haveIndex = true;
        const tally = child.mock.method(apy, 'getGlobalTally', async (height: number) => {
          assert.equal(height, 300);
          if (!funded) throw Error('unavailable tally');
          return {currentBaseHash: hash, lastBaseHash: hash};
        });
        const split = child.mock.method(apy, 'getMinerSplit', async () => 70n);
        child.mock.method(governanceRepository, 'stakingSourcePools', async () => ({
          blockNumber: 236, blockHash: hash, pools: haveIndex ? [indexed] : [],
        }));
        child.mock.method(provider, 'getLogs', async () =>
          !haveIndex && funded ? [event('Staked', [wallet, unit, indexed], 300)] : []);
        child.mock.method(blockchain, 'getPoolStakerAmount', async (pool: string) => {
          await setImmediate();
          overlap = tally.mock.callCount() === 1 && split.mock.callCount() === 1;
          return funded && pool === indexed ? unit : 0n;
        });
        assert.equal((await staking.getPortfolio(wallet)).balances.totalStaked, '1.0');
        assert.ok(overlap, 'tally and split waited for principal');
        assert.equal(tally.mock.callCount(), 1);
        assert.deepEqual(split.mock.calls[0].arguments, [300]);
        funded = false;
        assert.equal((await staking.getPortfolio(wallet)).balances.totalStaked, '0.0');
        haveIndex = false;
        const before = tally.mock.callCount();
        assert.equal((await staking.getPortfolio(wallet)).balances.totalStaked, '0.0');
        assert.equal(tally.mock.callCount(), before);
        funded = true;
        const first = await staking.getPortfolio(wallet);
        assert.equal(first.balances.totalStaked, '1.0');
        assert.equal(first.balances.weeklyEarnings, '0.1');
        assert.equal(tally.mock.callCount(), before + 1);
      });

      await sub.test('an active portfolio fails closed if the early projection read fails', async child => {
        child.mock.method(repository, 'getUserRecentActivity', async () => []);
        child.mock.method(apy, 'getGlobalTally', async () => { throw Error('private tally error'); });
        const response = await portfolio();
        assert.equal(response.status, 503);
        assert.doesNotMatch(await response.text(), /private tally error/);
      });

      await sub.test('late activity is unavailable without holding back verified balances', {timeout: 4_000}, async child => {
        child.mock.method(repository, 'getUserRecentActivity', () => new Promise(() => {}));
        const result = await staking.getPortfolio(wallet);
        assert.equal(result.history, null);
        assert.equal(result.balances.totalStaked, '5.0');
      });

      await sub.test('the combined endpoint is Mainnet only', async child => {
        child.mock.method(repository, 'getUserRecentActivity', async () => []);
        const chain = config.NETWORK_ID;
        try {
          config.NETWORK_ID = '1043';
          assert.equal((await portfolio()).status, 404);
        } finally { config.NETWORK_ID = chain; }
      });

      await sub.test('malformed wallets and query parameters never trigger position reads', async () => {
        const count = sources.mock.callCount();
        for (const suffix of ['bad', wallet + '?limit=900', wallet + '?cursor=1_0', wallet.slice(2)]) {
          const response = await fetch(base + '/portfolio/' + suffix);
          assert.equal(response.status, 400);
          assert.match(response.headers.get('cache-control') ?? '', /no-store/);
        }
        assert.equal(sources.mock.callCount(), count);
      });

      await sub.test('incomplete indexes and interrupted reads fail closed without leaking or caching errors', async child => {
        ready = false;
        try { assert.equal((await portfolio()).status, 503); }
        finally { ready = true; }
        child.mock.method(repository, 'getUserRecentActivity', async () => { throw Error('private db'); });
        let failing = true;
        child.mock.method(blockchain, 'getPoolStakerYield', async () => {
          if (failing) throw Error('private node');
          return unit;
        });
        const failure = await portfolio();
        assert.equal(failure.status, 503);
        assert.doesNotMatch(await failure.text(), /private node|private db/);
        failing = false;
        const { data } = await (await portfolio()).json();
        assert.equal(data.rewards.totalPendingRewards, '2.0');
        assert.equal(data.history, null);
        assert.equal(data.balances.totalStaked, '5.0');
      });

      await sub.test('a changed head after reward calculation invalidates the whole response', async child => {
        let changed = false;
        child.mock.method(repository, 'getUserRecentActivity', async () => []);
        child.mock.method(blockchain, 'getPoolStakerYield', async () => { changed = true; return unit; });
        const send = provider.send;
        child.mock.method(provider, 'send', async (method:string, args:unknown[]) =>
          changed && method === 'eth_getBlockByNumber' && args[0] === '0x12c'
            ? {number: args[0], hash: '0x' + 'ff'.repeat(32)} : send(method, args));
        const response = await portfolio();
        assert.equal(changed, true);
        assert.equal(response.status, 503);
        assert.equal((await response.json()).data, undefined);
      });

      await sub.test('rewards need no APY and a fresh wallet read includes miner self-stake', async child => {
        child.mock.method(apy, 'calculateApy', async () => { throw Error('unnecessary APY read'); });
        child.mock.method(provider, 'getLogs', async () => []);
        child.mock.method(blockchain, 'getPoolStakerAmount', async (address: string) =>
          [indexed, wallet].includes(address) ? unit : 0n);
        child.mock.method(blockchain, 'getPoolStakerYield', async (address: string) =>
          [indexed, wallet].includes(address) ? unit : 0n);
        const rewards = await staking.getUserRewardsAcrossPools(wallet);
        assert.equal(rewards.totalPendingRewards, '2.0');
        assert.deepEqual(rewards.pools.map(row => row.poolAddress).sort(), [indexed, wallet]);
      });

      await sub.test('unready indexes cannot return empty rewards or stale totals', async () => {
        ready = false;
        try {
          for (const path of ['rewards', 'totalStaked']) assert.equal((await request(path)).status, 503, path);
        } finally { ready = true; }
      });

      await sub.test('an unbonding-only pool is shown even without indexed or recent stake events', async child => {
        child.mock.method(governanceRepository, 'stakingSourcePools', async () => ({
          blockNumber: 236, blockHash: hash, pools: [],
        }));
        child.mock.method(provider, 'getLogs', async () => []);
        const total = await staking.getStakerTotalStaked(wallet);
        assert.equal(parseEther(total.totalStaked), 0n);
        assert.equal(total.totalUnbonding, '5.0');
        assert.deepEqual(total.pools.map(row => row.poolAddress), [exiting]);
      });

      await sub.test('failed principal reads return a safe 503 and can be retried immediately', async child => {
        let failing = true;
        child.mock.method(blockchain, 'getPoolStakerAmount', async (address: string) => {
          if (failing && address === moved) throw Error('private provider failure');
          return address === moved ? unit : 0n;
        });
        for (const path of ['totalStaked', 'rewards']) {
          const response = await request(path);
          assert.equal(response.status, 503, path);
          assert.doesNotMatch(await response.text(), /private provider/);
        }
        failing = false;
        const response = await request('totalStaked');
        assert.equal(response.status, 200);
        assert.equal((await response.json()).data.totalStaked, '1.0');
      });

      await sub.test('a changed source boundary invalidates the wallet snapshot', async child => {
        child.mock.method(governanceRepository, 'stakingSourcePools', async () => ({
          blockNumber: 236, blockHash: '0x' + 'cd'.repeat(32), pools: [indexed],
        }));
        assert.equal((await request('totalStaked')).status, 503);
      });

      await sub.test('a changed head after contract reads invalidates both totals and rewards', async child => {
        const send = provider.send;
        let changed = false;
        child.mock.method(blockchain, 'getPoolStakerAmount', async () => {
          changed = true;
          return unit;
        });
        // Simulate a cached getBlock that still returns the original hash.
        child.mock.method(provider, 'send', async (method:string, args:unknown[]) => {
          if (changed && method === 'eth_getBlockByNumber' && args[0] === '0x12c') {
            return {number:args[0], hash:'0x' + 'ef'.repeat(32)};
          }
          return send(method,args);
        });
        for (const path of ['totalStaked', 'rewards']) {
          changed = false;
          assert.equal((await request(path)).status, 503, path);
          assert.equal(changed, true);
        }
      });

      await sub.test('invalid unconfirmed logs cannot silently change portfolio totals', async child => {
        for (const badLog of [
          {...pending[0], removed: true},
          {...pending[0], blockNumber: 236},
          {...pending[0], blockNumber: 301},
          {...pending[0], address: profile.legacyStakingProxy},
          event('Staked', [indexed, unit, recent], 237),
        ]) {
          const invalid = child.mock.method(provider, 'getLogs', async () => [badLog]);
          assert.equal((await request('totalStaked')).status, 503);
          invalid.mock.restore();
        }
      });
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
