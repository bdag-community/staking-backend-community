import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { ethers } from 'ethers';
import { MainnetEligibility, EligibilityPreparing } from '../src/services/mainnet-eligibility';
import { ContractRegistry, eventAbiFor } from '../src/contracts/contract-registry';

const activation = 32_116_701;
const block = 35_918_400;
const operator = ethers.getAddress('0x' + 'a1'.repeat(20));
const hash = ethers.id('snapshot');
const abi = new ethers.Interface([...new ethers.Interface(eventAbiFor('stakingCredential')).fragments, 'function stakingSourceAt(uint256) view returns (address)']);

function fixture() {
  const profile = JSON.parse(readFileSync(new URL('./fixtures/mainnet-profile.fixture.json', import.meta.url), 'utf8'));
  for (const pin of Object.values(profile.runtimePins) as any[]) pin.codeHash = ethers.keccak256('0x6000');
  profile.epochClock.codeHash = profile.runtimePins.reader.codeHash;
  const state = {
    epoch: 45, head: block + 64, version: profile.stakingProxy, censuses: 0, reads: 0,
    commitment: '0x2a2c5a9b95edb92ef988d78d04fc0e7242fe94658296672877f84ad0a845d973',
    branch: hash, index: hash, ready: true, total: 300n, votes: 300n, code: '0x6000',
    now: 0, errors: [] as string[],
  };
  const service = new MainnetEligibility(message => state.errors.push(message), () => state.now);
  const source = {
    confirmations: 64, manifest: { stakers: [], pools: [] }, digest: 'a'.repeat(64), profile,
    registry: new ContractRegistry([
      ...['miningCredential', 'stakingCredential'].map(kind => ({ kind, address: profile.contracts[kind], version: kind, fromBlock: activation })),
      { kind: 'staking', version: 'v1', fromBlock: 0, address: profile.legacyStakingProxy },
      { kind: 'staking', version: 'v2', fromBlock: activation, address: profile.stakingProxy },
    ]),
    indexedHash: async () => state.index,
    census: async (epoch: number, confirmed: number, scope: unknown) => {
      state.censuses++;
      assert.equal(epoch, state.epoch);
      assert.equal(confirmed, state.head - 64);
      assert.deepEqual(scope, { version: 'v2', activationBlock: activation });
      return { blockNumber: block, blockHash: hash, miningSources: [operator], stakingSources: [operator],
        stakingSourcePools: [{ wallet: operator, pool: operator }], delegationSources: {} };
    },
    read: async (method: string, params: any[]) => {
      state.reads++;
      if (method === 'eth_chainId') return '0x57c';
      if (method === 'eth_blockNumber') return ethers.toQuantity(state.head);
      if (method === 'eth_getBlockByNumber') {
        const n = Number(params[0]);
        if (n === activation) return { hash: '0xa970218ee521d8a57b8640faa82739da6349b47fb11f65f9c86a0067effa4f6e', stateRoot: '0xb39ff199786ca9e3577ac38148e9c8532567f3a62f2cc3b34badfc646484cd26' };
        if (n === 0) return { number: params[0], hash: profile.genesisHash, stateRoot: profile.genesisStateRoot };
        if (n === profile.baseline.number) return profile.baseline;
        return { number: params[0], hash: n === block ? state.branch : ethers.id(String(n)) };
      }
      if (method === 'eth_getStorageAt') {
        if (params[1] === ethers.id('bdag.mainnet.dao.staking.v2.activation')) return ethers.toBeHex(activation, 32);
        if (params[1] === ethers.id('bdag.mainnet.dao.staking.v2.manifest')) return state.commitment;
        return ethers.zeroPadValue(profile.runtimePins[params[0] === profile.stakingProxy ? 'stakingV2Implementation' : 'legacyImplementation'].address, 32);
      }
      if (method === 'eth_getCode') return state.code;
      assert.equal(method, 'eth_call');
      assert.match(params[1], /^0x[0-9a-f]+$/);
      const tx = abi.parseTransaction(params[0])!;
      const results: Record<string, unknown> = { currentEpoch: state.epoch, totalSupplyAt: state.total,
        votingReady: state.ready, delegateAt: operator, poolsOf: [], isDelegate: false, getVotes: state.votes, stakingSourceAt: state.version };
      if (tx.name === 'stakingSourceAt') assert.equal(tx.args[0], BigInt(state.epoch - 1));
      return abi.encodeFunctionResult(tx.fragment, [results[tx.name]]);
    },
  };
  const get = (epoch = state.epoch) => service.get(epoch, source);
  const warm = async () => { await assert.rejects(get(), EligibilityPreparing); await setImmediate(); };
  return { state, get, warm, source };
}

test('Mainnet coalesces requests for a complete epoch, verifies cache hits and ignores unrelated epochs', async () => {
  const { get, state } = fixture();
  await assert.rejects(get(44), /current voting epoch/);
  await Promise.all(Array.from({ length: 16 }, () => assert.rejects(get(), EligibilityPreparing)));
  await setImmediate();
  assert.deepEqual(state.errors, []);
  const reads = state.reads;
  const [a,b] = await Promise.all([get(), get()]);
  assert.equal(state.censuses, 1);
  assert.equal(a,b);
  assert.ok(state.reads > reads);
  assert.deepEqual(a.eligibleTotals,{mining:'300',staking:'300'});
  assert.equal(a.provenance.complete,true);
  assert.equal(a.provenance.blockNumber,block);
  assert.equal(a.entries.length,2);
  await assert.rejects(get(46), /current voting epoch/);
  assert.equal(await get(),a);
  state.epoch++;
  await assert.rejects(get(45), /current voting epoch/);
  await assert.rejects(get(), EligibilityPreparing);
  await setImmediate();
  assert.equal((await get()).provenance.epoch,46);
  assert.equal(state.censuses,2);
});

test('Mainnet guards the active source and proof before excluding any Legacy history', async () => {
  for (const change of ['version','commitment','code'] as const) {
    const {state, warm, get, source} = fixture();
    state[change] = change === 'version' ? source.profile.legacyStakingProxy : '0x1234';
    await warm();
    assert.equal(state.censuses, 0);
    assert.equal(state.errors.length, 1);
    await assert.rejects(get(), /unavailable/);
  }
});

test('A partial census never becomes eligible and recovers only after the backoff', async () => {
  const {state, warm, get} = fixture();
  state.votes--;
  await warm();
  assert.match(state.errors[0], /conserve/);
  await assert.rejects(get(), /unavailable/);
  state.now += 16000;
  state.votes++;
  await warm();
  assert.equal((await get()).entries.length,2);
  assert.equal(state.censuses,2);
});

test('Mainnet never serves a cached result across a change of canonical evidence, supply, readiness or release', async () => {
  for (const mutate of [
    s => s.index = ethers.id('rewind'), s => s.branch = ethers.id('reorg'),
    s => s.head--, s => s.total++, s => s.ready = false,
    s => s.code = '0x60', s => s.commitment = ethers.ZeroHash,
  ] as Array<(s: ReturnType<typeof fixture>['state']) => unknown>) {
    const {state, warm, get} = fixture();
    await warm();
    assert.equal((await get()).provenance.epoch,45);
    mutate(state);
    await assert.rejects(get());
  }
});

test('A failed Mainnet worker stops its siblings before another candidate can be queried', async () => {
  const { source, state, warm, get } = fixture();
  const census = source.census;
  source.census = async (...args) => ({
    ...await census(...args),
    miningSources: Array.from({length: 30}, (_, i) => ethers.toBeHex(i + 1, 20)),
  });
  let started = 0;
  let resume!: () => void;
  const waiting = new Promise<void>(resolve => { resume = resolve; });
  const read = source.read;
  source.read = async (method, params) => {
    if (method === 'eth_call' && abi.parseTransaction(params[0])!.name === 'delegateAt') {
      if (++started === 1) throw Error('read failed');
      await waiting;
    }
    return read(method, params);
  };
  await warm();
  assert.equal(started, 4);
  assert.equal(state.errors.length, 1);
  resume();
  await setImmediate();
  assert.equal(started, 4);
  await assert.rejects(get(), /unavailable/);
});

test('Mainnet refuses shallow confirmations and a rollover during build', async () => {
  const { source, state, warm, get } = fixture();
  source.confirmations = 63;
  await assert.rejects(get(), /Invalid Mainnet eligibility boundary/);
  assert.equal(state.reads, 0);
  source.confirmations = 64;
  const read = source.read;
  source.read = async (method, params) => {
    const value = await read(method, params);
    if (method === 'eth_call' && abi.parseTransaction(params[0])!.name === 'getVotes') state.epoch = 46;
    return value;
  };
  await warm();
  assert.match(state.errors[0], /current voting epoch/);
  await assert.rejects(get(45), /unavailable/);
});

async function movingTip() {
  const ctx = fixture();
  await ctx.warm();
  const { source, state } = ctx;
  const original = source.read;
  const samples: number[] = [];
  const tipReads = new Map<number, number>();
  const movement = { changes: 1, afterChange: () => {} };
  const boundary = source.indexedHash;
  source.indexedHash = async () => { samples.push(state.head); return boundary(); };
  source.read = async (method, params) => {
    const value = await original(method, params);
    if (method !== 'eth_getBlockByNumber' || Number(params[0]) !== state.head) return value;
    const count = (tipReads.get(state.head) ?? 0) + 1;
    tipReads.set(state.head, count);
    if (count === 2 && movement.changes-- > 0) {
      state.head += 3;
      movement.afterChange();
      return { ...(value as object), hash: ethers.id('new canonical tip') };
    }
    return value;
  };
  return { ...ctx, samples, movement };
}

test('A replaced tip triggers one shared, full verification against a fresh head', async () => {
  const { get, samples, state } = await movingTip();
  const initial = state.head;
  const [a, b] = await Promise.all([get(), get()]);
  assert.equal(a,b);
  assert.deepEqual(samples, [initial, initial + 3]);
  assert.equal(a.provenance.blockHash, hash);
  assert.equal(state.censuses, 1);
});

test('Persistent tip changes and an exhausted read budget fail closed', async () => {
  const unstable = await movingTip();
  unstable.movement.changes = 10;
  await assert.rejects(unstable.get(), /tip changed/);
  assert.equal(unstable.samples.length, 2);
  const slow = await movingTip();
  slow.movement.afterChange = () => { slow.state.now += 9_500; };
  await assert.rejects(slow.get(), /deadline/);
  assert.equal(slow.samples.length, 1);
});

test('Retry never carries forward the first verification or serves a changed snapshot', async () => {
  type State = ReturnType<typeof fixture>['state'];
  for (const change of [
    (s: State) => { s.index = ethers.id('rewind'); },
    (s: State) => { s.branch = ethers.id('reorg'); },
    (s: State) => { s.head = block + 63; },
    (s: State) => { s.total++; },
    (s: State) => { s.ready = false; },
    (s: State) => { s.commitment = ethers.ZeroHash; },
    (s: State) => { s.epoch++; },
    (s: State) => { s.version = ethers.ZeroAddress; },
  ]) {
    const { get, movement, state } = await movingTip();
    movement.afterChange = () => change(state);
    await assert.rejects(get(45));
    assert.equal(state.censuses, 1);
  }
});

test('Loss of confirmation depth and malformed tip evidence never initiate another sample', async () => {
  for (const loseDepth of [true, false]) {
    const { source, get, samples, state } = await movingTip();
    const read = source.read;
    let heads = 0;
    source.read = async (method, params) => {
      if (method === 'eth_blockNumber' && ++heads === 2 && loseDepth) return ethers.toQuantity(block + 63);
      if (method === 'eth_getBlockByNumber' && Number(params[0]) === state.head && !loseDepth) return null;
      return read(method,params);
    };
    await assert.rejects(get(), loseDepth ? /confirmation/ : /Invalid eligibility header/);
    assert.equal(samples.length, 1);
  }
});
