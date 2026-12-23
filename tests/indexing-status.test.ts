import test, { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const path = fileURLToPath(new URL('./fixtures/mainnet-profile.fixture.json', import.meta.url));
const raw = readFileSync(path);
const profile = JSON.parse(raw.toString());
const hash = '0x' + 'ab'.repeat(32);
const changed = '0x' + 'cd'.repeat(32);
const start = 32_116_701;
const tip = start + 100;
Object.assign(process.env, {
  NETWORK_ID: '1404', RPC_URL: 'http://127.0.0.1:1', INDEXER_HISTORY_SCOPE: 'mainnet-activation',
  INDEXER_START_BLOCK: String(start), INDEXER_CONFIRMATIONS: '64', EXPECTED_GENESIS_HASH: profile.genesisHash,
  GOVERNANCE_FIXTURE_MANIFEST_PATH: path, GOVERNANCE_FIXTURE_MANIFEST_HASH: createHash('sha256').update(raw).digest('hex'),
  STAKING_CONTRACT_ADDRESS: profile.stakingProxy, DB_HOST: '127.0.0.1', DB_PORT: '1',
  DB_NAME: 'unused', DB_USER: 'unused', DB_PASS: 'unused',
});

async function fixture(t: TestContext) {
  const { getIndexingStatus } = await import('../src/services/indexing-status');
  const { default: config } = await import('../src/config/app.config');
  const { default: blockchain } = await import('../src/services/blockchain.service');
  const { default: logger } = await import('../src/helpers/logger.helper');
  const { sequelize, IndexedBlock, IndexerState } = await import('../src/models/index.model');
  const state = { samples: 0, history: 0, boundaries: 0, tips: 0, retries: 0,
    changes: 0, failure: '', onVerify: () => {} };
  t.mock.method(logger, 'warn', () => { state.retries++; });
  t.mock.method(sequelize, 'transaction', async (_options: unknown, work: () => Promise<unknown>) => {
    state.samples++;
    if (state.failure === 'db') throw Error('private diagnostic');
    return work();
  });
  t.mock.method(IndexerState, 'findByPk', async (key: string) =>
    ({ lastBlock: key === 'last_indexed_block' ? start + state.samples : start - 1 }));
  t.mock.method(IndexedBlock, 'findByPk', async (height: number) =>
    state.failure === 'missing watermark' ? null :
      { blockNumber: height, blockHash: state.failure === 'bad watermark' ? '0xab' : hash });
  t.mock.method(blockchain, 'getProvider', () => ({
    async send(method: string, params: string[]) {
      if (method === 'eth_chainId') return state.failure === 'identity' ? '0x0' : '0x' + Number(config.NETWORK_ID).toString(16);
      if (params[0] === '0x0') return { hash: profile.genesisHash, stateRoot: profile.genesisStateRoot };
      state.history++;
      return profile.baseline;
    },
    async getBlock(n: number | 'latest') {
      if (n === 0) return { number: 0, hash: profile.genesisHash };
      if (n === 'latest') {
        state.tips++;
        if (state.failure === 'rpc') throw Error('private diagnostic');
        if (state.failure === 'low') return { number: start + 64, hash };
        if (state.failure === 'bad tip') return { number: tip, hash: '0x123' };
        return { number: tip, hash };
      }
      if (n < tip) {
        state.boundaries++;
        if (state.failure === 'wrong watermark height') return { number: n - 1, hash };
        return { number: n, hash: state.failure === 'boundary' ? changed : hash };
      }
      state.onVerify();
      if (state.failure === 'missing') return null;
      if (state.failure === 'bad hash') return { number: n, hash: '0x123' };
      if (state.failure === 'wrong height') return { number: n + 1, hash: changed };
      return { number: n, hash: state.samples <= state.changes ? changed : hash };
    },
  }));
  return { state, read: getIndexingStatus, config };
}

const unavailable = (e: unknown) => e instanceof Error && 'statusCode' in e && e.statusCode === 503 && !e.message.includes('private');

test('Mainnet resamples two replaced tips and returns only the freshly verified watermark', async t => {
  const { state, read } = await fixture(t);
  state.changes = 2;
  const result = await read();
  assert.equal(result.status, 'ready');
  assert.equal(result.indexedThroughBlock, start + 3);
  assert.deepEqual([state.samples, state.history, state.boundaries, state.tips, state.retries], [3,3,3,3,2]);
});

test('persistent tip changes return 503 after three complete attempts', async t => {
  const { state, read } = await fixture(t);
  state.changes = 100;
  await assert.rejects(read(), unavailable);
  assert.equal(state.samples, 3);
  assert.equal(state.retries, 2);
});

test('a missing tip or shallow head can never satisfy the gate without a fresh valid sample', async t => {
  const { state, read } = await fixture(t);
  for (const failure of ['low','missing']) {
    state.failure = failure;
    const before = state.samples;
    await assert.rejects(read(), unavailable, failure);
    assert.equal(state.samples, before + 3);
  }
});

test('missing watermarks, malformed evidence and permanent failures do not trigger retries', async t => {
  const { state, read } = await fixture(t);
  for (const failure of ['db','missing watermark','bad watermark','wrong watermark height','identity','rpc',
    'boundary','bad tip','bad hash','wrong height']) {
    state.failure = failure;
    const before = state.samples;
    await assert.rejects(read(), unavailable, failure);
    assert.equal(state.samples, before + 1);
    assert.equal(state.retries, 0);
  }
});

test('a permanent fault on a resample stops immediately without serving the first observation', async t => {
  const { state, read } = await fixture(t);
  state.changes = 1;
  state.onVerify = () => { state.failure = 'db'; };
  await assert.rejects(read(), unavailable);
  assert.equal(state.samples, 2);
  assert.equal(state.retries, 1);
  assert.equal(state.tips, 1);
});

test('one shared deadline covers a retry even if the new tip is stable', async t => {
  const { state, read } = await fixture(t);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  state.changes = 1;
  state.onVerify = () => { if (state.samples === 2) now = 6001; };
  await assert.rejects(read(), unavailable);
  assert.equal(state.samples, 2);
});

test('Testnet still performs a single read on a tip change', async t => {
  const { state, read, config } = await fixture(t);
  const prior = { NETWORK_ID: config.NETWORK_ID, INDEXER_HISTORY_SCOPE: config.INDEXER_HISTORY_SCOPE };
  t.after(() => { Object.assign(config, prior); });
  Object.assign(config, { NETWORK_ID: '1043', INDEXER_HISTORY_SCOPE: 'full-history' });
  state.changes = 1;
  await assert.rejects(read(), /Head changed during verification/);
  assert.equal(state.samples, 1);
  assert.equal(state.retries, 0);
});
