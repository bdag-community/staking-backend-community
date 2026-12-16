import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { ethers } from 'ethers';
import { MainnetApiReadProvider, RpcReadProvider } from '../src/services/rpc-read-provider';

async function fixture(run: (provider: RpcReadProvider, requests: any[]) => Promise<void>, failFirst = false) {
  const requests: any[] = [];
  const server = http.createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += chunk;
    const parsed = JSON.parse(body);
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    const values = await Promise.all(rows.map(async row => {
      requests.push(row); const ordinal = requests.length; await new Promise(resolve => setTimeout(resolve, 25));
      if (failFirst && ordinal === 1) return { jsonrpc: "2.0", id: row.id, error: { code: -32000, message: "fixture refusal" } };
      return { jsonrpc: '2.0', id: row.id, result: row.method === 'eth_chainId' ? '0x1f48' : '0x01' };
    }));
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(Array.isArray(parsed) ? values : values[0]));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const provider = new RpcReadProvider(`http://127.0.0.1:${address.port}`, 8008, { staticNetwork: true, batchMaxCount: 1 });
  try { await run(provider, requests); }
  finally { provider.destroy(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
}
const call = [{ to: '0x0000000000000000000000000000000000000001', data: '0x12345678' }, '0x123'];

test('twenty overlapping identical fixed-block reads dispatch once, then a later read dispatches again', async () => {
  await fixture(async (provider, requests) => {
    const values = await Promise.all(Array.from({ length: 20 }, () => provider.send('eth_call', call)));
    assert.deepEqual(values, Array(20).fill('0x01'));
    assert.equal(requests.filter(row => row.method === 'eth_call').length, 1);
    await provider.send('eth_call', call);
    assert.equal(requests.filter(row => row.method === 'eth_call').length, 2);
  });
});
test('different fixed blocks and calldata never share a read', async () => {
  await fixture(async (provider, requests) => {
    await Promise.all([provider.send('eth_call', call), provider.send('eth_call', [call[0], '0x124']), provider.send('eth_call', [{ ...call[0] as object, data: '0x87654321' }, '0x123'])]);
    assert.equal(requests.length, 3);
  });
});
test('latest, pending and write operations are never coalesced', async () => {
  await fixture(async (provider, requests) => {
    for (const tag of ['latest', 'pending']) await Promise.all([provider.send('eth_call', [call[0], tag]), provider.send('eth_call', [call[0], tag])]);
    await Promise.all([provider.send('evm_snapshot', []), provider.send('evm_snapshot', [])]);
    assert.equal(requests.length, 6);
  });
});

test('a shared failed fixed-block read is removed so a later attempt can recover', async () => {
  await fixture(async (provider, requests) => {
    const failed = await Promise.allSettled([provider.send('eth_call', call), provider.send('eth_call', call)]);
    assert(failed.every(result => result.status === 'rejected'));
    assert.equal(requests.length, 1);
    assert.equal(await provider.send('eth_call', call), '0x01');
    assert.equal(requests.length, 2);
  }, true);
});

test('Mainnet batches bounded reads, matches unordered IDs, and never retries HTTP 429 or dispatches writes', async () => {
  const batches: number[] = [];
  let mode: 'ok' | 'missing' | 'duplicate' | 'busy' = 'ok';
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    const rows = Array.isArray(payload) ? payload : [payload];
    batches.push(rows.length);
    if (mode === 'busy') { res.writeHead(429); res.end(); return; }
    const replies = rows.map(row => ({ jsonrpc: '2.0', id: row.id, result: row.params[0] })).reverse();
    if (mode === 'missing') replies.pop();
    if (mode === 'duplicate') replies[1].id = replies[0].id;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(Array.isArray(payload) ? replies : replies[0]));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const provider = new MainnetApiReadProvider(`http://127.0.0.1:${address.port}`);
  const request = (tag: string) => provider.send('eth_getBlockByNumber', [tag, false]);
  try {
    await assert.rejects(provider.send('eth_sendRawTransaction', []), /only reads/);
    assert.equal(batches.length, 0);
    const tags = Array.from({ length: 17 }, (_, i) => '0x' + i.toString(16));
    assert.deepEqual(await Promise.all(tags.map(request)), tags);
    assert.ok(batches.every(size => size > 0 && size <= 8));
    assert.ok(batches.some(size => size > 1));
    assert.equal(batches.reduce((total, size) => total + size, 0), tags.length);
    for (const fault of ['missing','duplicate'] as const) {
      mode = fault;
      await assert.rejects(provider._send([42, 43].map(id => ({
        id, jsonrpc: '2.0', method: 'eth_getBlockByNumber', params: [String(id), false],
      }))), /response IDs/);
    }
    mode = 'busy';
    const count = batches.length;
    await assert.rejects(request('0x44'));
    assert.equal(batches.length, count + 1);
    mode = 'ok';
    assert.equal(await request('0x45'), '0x45');
  } finally {
    provider.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

const readBatch = (id: number): ethers.JsonRpcPayload =>
  ({ jsonrpc: '2.0', method: 'eth_blockNumber', params: [], id });

test('Mainnet transfers released slots in FIFO order and rejects queue overflow and writes', async t => {
  const provider = new MainnetApiReadProvider('http://127.0.0.1:1');
  const sent: number[] = [];
  const finish: (() => void)[] = [];
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  t.mock.method(ethers.JsonRpcProvider.prototype, '_send', async ({ id }: ethers.JsonRpcPayload) => {
    sent.push(id);
    await new Promise<void>(resolve => finish.push(resolve));
    if (id === 0) throw Error('upstream unavailable');
    return [{ id, result: '0x1' }];
  });
  try {
    const requests = Array.from({ length: 30 }, (_, i) => provider._send(readBatch(i)));
    const completion = Promise.allSettled(requests);
    await flush();
    assert.equal(sent.length, 10);
    await assert.rejects(provider._send({ ...readBatch(30), method: 'eth_sendRawTransaction' }), /Invalid/);
    await assert.rejects(provider._send(readBatch(31)), /busy/);
    for (let i = 0; i < 30; i++) {
      finish[i]();
      await flush();
      assert.equal(sent.length, Math.min(i + 11, 30));
    }
    assert.deepEqual(sent, Array.from({ length: 30 }, (_, i) => i));
    const results = await completion;
    assert.equal(results[0].status, 'rejected');
    assert.ok(results.slice(1).every(r => r.status === 'fulfilled'));
  } finally {
    provider.destroy();
  }
});

test('expired Mainnet reads are removed before any later slot can dispatch them', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const provider = new MainnetApiReadProvider('http://127.0.0.1:1');
  const sent: number[] = [];
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(ethers.JsonRpcProvider.prototype, '_send', async ({ id }: ethers.JsonRpcPayload) => {
    sent.push(id);
    await hold;
    return [{ id, result: '0x1' }];
  });
  try {
    const active = Array.from({ length: 10 }, (_, i) => provider._send(readBatch(i)));
    const expired = assert.rejects(provider._send(readBatch(10)), /busy/);
    t.mock.timers.tick(1_500);
    await expired;
    const next = provider._send(readBatch(11));
    release();
    await Promise.all([...active, next]);
    assert.deepEqual(sent, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 11]);
  } finally {
    provider.destroy();
  }
});

test('Mainnet cancels stalled HTTP reads even if a custom transport ignores timeout', { timeout: 2_000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const provider = new MainnetApiReadProvider('http://127.0.0.1:1');
  const connection = provider._getConnection();
  assert.equal(connection.timeout, 10_000);
  const transport = new ethers.FetchRequest('http://127.0.0.1:1');
  transport.timeout = connection.timeout;
  transport.getUrlFunc = (_req, signal) => new Promise((_resolve, reject) => {
    signal!.addListener(() => reject(new Error('aborted')));
  });
  t.mock.method(ethers.JsonRpcProvider.prototype, '_getConnection', () => transport);
  try {
    const failed = assert.rejects(provider._send(readBatch(0)), /aborted/);
    await new Promise<void>(resolve => setImmediate(resolve));
    t.mock.timers.tick(10_001);
    await failed;
  } finally {
    provider.destroy();
  }
});
