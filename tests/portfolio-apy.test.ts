import assert from 'node:assert/strict';
import test from 'node:test';
import { ethers } from 'ethers';

const pool = '0x' + '11'.repeat(20);
const tally = '0x' + '22'.repeat(20);
const current = ethers.toBeHex(100, 32);
const previous = ethers.toBeHex(101, 32);
const slot = (base: string) => BigInt(ethers.solidityPackedKeccak256(
  ['bytes32', 'bytes32'], [ethers.zeroPadValue(pool, 32), base],
));
Object.assign(process.env, {
  NETWORK_ID: '1404', RPC_URL: 'http://127.0.0.1:1',
  STAKING_CONTRACT_ADDRESS: '0x1000000000000000000000000000000000000020',
  CHAIN_TALLY_ADDRESS: tally, SUBSIDY_REDUCTION_INTERVAL: '1000',
});

test('portfolio APY uses the pinned block through the RPC layer and isolates the latest split cache', async t => {
  const { default: chain } = await import('../src/services/blockchain.service');
  const { default: apy } = await import('../src/services/apy.service');
  const reads: Array<[string, string]> = [];
  t.mock.method(chain.getProvider(), 'send', async (method: string, params: unknown[]) => {
    if (method === 'eth_chainId') return '0x57c';
    const tag = String(params.at(-1));
    if (method === 'eth_getStorageAt') {
      const key = BigInt(String(params[1]));
      reads.push(['storage', tag]);
      if (key === 2n) return current;
      if (key === 3n) return previous;
      if (key === slot(current)) return ethers.toBeHex(ethers.parseEther('5'), 32);
      if (key === slot(previous)) return ethers.toBeHex(ethers.parseEther('2000'), 32);
    }
    if (method === 'eth_call') {
      const data = (params[0] as {data: string}).data;
      for (const [signature, result] of [
        ['minerSplit()', tag === 'latest' ? 70n : 80n],
        ['poolTotalAssets(address)', ethers.parseEther('40')],
        ['poolTotalStake(address)', ethers.parseEther('35')],
      ] as const) {
        if (!data.startsWith(ethers.id(signature).slice(0, 10))) continue;
        reads.push([signature, tag]);
        return ethers.toBeHex(result, 32);
      }
    }
    throw Error('Unexpected RPC ' + method);
  });
  assert.equal(await apy.getMinerSplit(), 70n);
  reads.length = 0;
  const block = {number: 1005} as ethers.Block;
  const [bases, split] = await Promise.all([apy.getGlobalTally(1005), apy.getMinerSplit(1005)]);
  const result = await apy.calculateApy(pool, block, bases, split, 1005);
  assert.equal(split, 80n);
  assert.equal(await apy.getMinerSplit(), 70n);
  assert.equal(result.totalStaked, '35.0');
  assert.equal(result.weeklyYield, '241920.0');
  assert.equal(reads.length, 7);
  assert.ok(reads.every(([, tag]) => tag === ethers.toQuantity(1005)));
});

test('pinned APY skips the previous tally outside the early epoch and fails closed on bad reads', async t => {
  const { default: chain } = await import('../src/services/blockchain.service');
  const { default: apy } = await import('../src/services/apy.service');
  const { default: logger } = await import('../src/helpers/logger.helper');
  t.mock.method(logger, 'error', () => undefined);
  const bases = { currentBaseHash: current, lastBaseHash: previous };
  const block = {number: 1500} as ethers.Block;
  const storage = t.mock.method(chain, 'getStorage', async () => ethers.toBeHex(ethers.parseEther('500'), 32));
  t.mock.method(chain, 'getPoolTotalAssets', async () => ethers.parseEther('40'));
  t.mock.method(chain, 'getPoolTotalStaked', async () => ethers.parseEther('35'));
  const estimate = await apy.calculateApy(pool, block, bases, 80n, 1500);
  assert.equal(estimate.weeklyYield, '120960.0');
  assert.equal(storage.mock.callCount(), 1);
  assert.deepEqual(storage.mock.calls[0].arguments, [tally, ethers.toBeHex(slot(current), 32), 1500]);
  await assert.rejects(apy.calculateApy(pool, block, bases, 80n, 1501), {statusCode: 503});
  t.mock.method(chain, 'getMinerSplit', async () => { throw Error('unavailable split'); });
  await assert.rejects(apy.getMinerSplit(1500), {statusCode: 503});
});

test('without shared inputs the pinned path reads its own block and rejects missing tally data', async t => {
  const { default: chain } = await import('../src/services/blockchain.service');
  const { default: apy } = await import('../src/services/apy.service');
  const { default: logger } = await import('../src/helpers/logger.helper');
  t.mock.method(logger, 'error', () => undefined);
  const block = t.mock.method(chain, 'getBlock', async (number: number) => ({number}));
  t.mock.method(chain, 'getLatestBlock', async () => { throw Error('unpinned block'); });
  t.mock.method(chain, 'getMinerSplit', async () => 80n);
  t.mock.method(chain, 'getPoolTotalAssets', async () => ethers.parseEther('40'));
  t.mock.method(chain, 'getPoolTotalStaked', async () => ethers.parseEther('35'));
  let missing = false;
  t.mock.method(chain, 'getStorage', async (_address: string, key: string, tag?: number) => {
    assert.equal(tag, 1500);
    if (BigInt(key) === 2n) return current;
    if (BigInt(key) === 3n) return previous;
    assert.equal(BigInt(key), slot(current));
    return missing ? '' : ethers.ZeroHash;
  });
  const read = () => apy.calculateApy(pool, undefined, undefined, undefined, 1500);
  assert.equal((await read()).weeklyYield, '0.0');
  assert.deepEqual(block.mock.calls[0].arguments, [1500]);
  missing = true;
  await assert.rejects(read(), {statusCode: 503});
});
