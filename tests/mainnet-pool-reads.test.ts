import assert from 'node:assert/strict';
import test from 'node:test';
import { ZeroHash, parseEther } from 'ethers';

Object.assign(process.env, {
  NETWORK_ID: '1404', RPC_URL: 'http://127.0.0.1:1',
  STAKING_CONTRACT_ADDRESS: '0x1000000000000000000000000000000000000020',
  DB_PORT: '1', DB_HOST: '127.0.0.1', DB_NAME: 'unused',
});

test('Mainnet pool estimates distinguish a failed read from a verified zero', async t => {
  const { default: chain } = await import('../src/services/blockchain.service');
  const { default: apy } = await import('../src/services/apy.service');
  const { default: logger } = await import('../src/helpers/logger.helper');
  const { default: config } = await import('../src/config/app.config');
  t.mock.method(logger, 'error', () => undefined);
  t.mock.method(logger, 'warn', () => undefined);
  t.mock.method(chain, 'getLatestBlock', async () => ({number: 81}));
  t.mock.method(chain, 'getStorage', async () => ZeroHash);
  t.mock.method(chain, 'getPoolTotalAssets', async () => 0n);
  let failed = true;
  t.mock.method(chain, 'getPoolTotalStaked', async () => {
    if (failed) throw Error('private provider error');
    return 0n;
  });
  t.mock.method(chain, 'getMinerSplit', async () => { throw Error('private split error'); });
  const address = '0x0000000000000000000000000000000000000001';
  const read = () => apy.calculateApy(address, undefined, undefined, 70n);
  const unavailable = (e: unknown) => e instanceof Error && 'statusCode' in e &&
    e.statusCode === 503 && !e.message.includes('private');
  await assert.rejects(read(), unavailable);
  await assert.rejects(apy.getMinerSplit(), unavailable);
  failed = false;
  const empty = await read();
  assert.equal(parseEther(empty.totalStaked), 0n);
  assert.equal(empty.yearlyApy, 0);
  config.NETWORK_ID = '1043';
  failed = true;
  assert.equal((await read()).totalStaked, '0');
  assert.equal(await apy.getMinerSplit(), 70n);
});

test('a missing Mainnet estimate leaves existing pool tags and status unchanged', async t => {
  const { default: config } = await import('../src/config/app.config');
  config.NETWORK_ID = '1404';
  const { default: tags } = await import('../src/services/poolTags.service');
  const { default: repo } = await import('../src/repositories/staking.repository');
  const { default: apy } = await import('../src/services/apy.service');
  const { default: chain } = await import('../src/services/blockchain.service');
  const { default: logger } = await import('../src/helpers/logger.helper');
  t.mock.method(logger, 'error', () => undefined);
  t.mock.method(logger, 'info', () => undefined);
  const pools = ['0x01','0x02'].map(address => ({address, lastSeenTimestamp: 10}));
  const writes = t.mock.method(repo, 'updatePoolTags', async () => undefined);
  t.mock.method(repo, 'getAllPools', async () => pools);
  t.mock.method(repo, 'getGlobalPoolUnstakeRatios', async () => ({}));
  t.mock.method(repo, 'getGlobalPoolVolumes', async () => ({}));
  t.mock.method(chain, 'getLatestBlock', async () => ({timestamp: 11}));
  t.mock.method(apy, 'calculateApy', async (address: string) => {
    if (address === '0x02') throw Error('missing pool data');
    return {weeklyApy: 1};
  });
  await assert.rejects(tags.recalculateAllTags());
  assert.equal(writes.mock.callCount(), 0);
});
