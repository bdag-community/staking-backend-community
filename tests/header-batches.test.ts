import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { mapBounded } from "../src/indexing/bounded-reads";
import { assertCanonicalRange, assertCanonicalRangeTail } from "../src/indexing/canonical-range.validation";
import { catchUpConfirmedRanges, checkedHeader, headerBatchOptions, HeaderBatchProvider } from "../src/indexing/header-batches";

const quantity = (n: number) => "0x" + n.toString(16);
const hash = (n: number) => "0x" + n.toString(16).padStart(64, "0");
type Reply = { id: number; jsonrpc: string; result: ReturnType<typeof header> };
function header(n: number) {
  return {
    number: quantity(n), hash: hash(n), parentHash: hash(n - 1), timestamp: quantity(100 + n),
    gasLimit: "0x100000", gasUsed: "0x0", difficulty: "0x1", extraData: "0x", transactions: [],
    miner: "0x" + "11".repeat(20),
  };
}

async function fixture(
  transform: (replies: Reply[]) => Reply[],
  run: (provider: HeaderBatchProvider, stats: { peak: number; sizes: number[] }) => Promise<void>,
) {
  const stats = { peak: 0, sizes: [] as number[] };
  let active = 0;
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const raw = JSON.parse(body);
    const calls = Array.isArray(raw) ? raw : [raw];
    stats.sizes.push(calls.length);
    stats.peak = Math.max(stats.peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 35));
    const replies = transform(calls.map(call => ({
      id: call.id, jsonrpc: "2.0", result: header(Number(call.params[0])),
    })));
    active--;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(Array.isArray(raw) ? replies : replies[0]));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const provider = new HeaderBatchProvider(`http://127.0.0.1:${port}/archive`, headerBatchOptions(1404, "mainnet-activation", 2, 16)!);
  try { await run(provider, stats); }
  finally {
    provider.destroy();
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
  }
}

test("batching requires explicit Mainnet activation configuration and honors the HTTP limit", () => {
  assert.equal(headerBatchOptions(1043, "full-history", 8, 16), null);
  assert.equal(headerBatchOptions(1404, "full-history", 8, 16), null);
  assert.equal(headerBatchOptions(1404, "mainnet-activation", 8), null);
  assert.deepEqual(headerBatchOptions(1404, "mainnet-activation", 8, 16), { size: 16, parallelism: 3 });
  assert.deepEqual(headerBatchOptions(1404, "mainnet-activation", 1, 16), { size: 16, parallelism: 1 });
  for (const [size, parallelism] of [[17, 1], [16, 4], [0, 1], [16, 0], [1.5, 1]]) {
    assert.throws(() => headerBatchOptions(1404, "mainnet-activation", 16, size, parallelism), /limits/);
  }
});

test("out-of-order header replies are matched to requests with bounded parallel HTTP batches", async () => {
  await fixture(rows => rows.reverse(), async (provider, stats) => {
    const numbers = Array.from({ length: 83 }, (_, i) => i + 10);
    const blocks = await mapBounded(numbers, provider.readWindow, async n => checkedHeader(n, await provider.getBlock(n)));
    assert.deepEqual(blocks.map(b => b.number), numbers);
    assert.equal(blocks[0].timestamp, 110);
    assertCanonicalRange({ blocks, observations: [{ blockHash: hash(10), blockNumber: 10 }] });
    assert.equal(stats.sizes.reduce((n, count) => n + count, 0), numbers.length);
    assert.ok(stats.sizes.some(n => n > 1));
    assert.ok(stats.sizes.every(n => n <= 16));
    assert.ok(stats.peak <= 2);
  });
});

test("fresh rereads detect changed tails and block number substitution", async () => {
  let changed = false;
  await fixture(rows => {
    if (changed) rows[0].result.hash = hash(99);
    return rows;
  }, async (provider, stats) => {
    const block = checkedHeader(12, await provider.getBlock(12));
    changed = true;
    const tail = checkedHeader(12, await provider.getBlock(12));
    assert.equal(stats.sizes.length, 2);
    assert.throws(() => assertCanonicalRangeTail({ blocks: [block], observations: [] }, tail), /changed/);
    assert.throws(() => checkedHeader(13, block), /mismatched/);
    assert.throws(() => checkedHeader(13, null), /mismatched/);
    await assert.rejects(provider.getBlock("latest"), /Invalid numbered header/);
  });
});

test("unknown response ids and repeated ids invalidate the HTTP response", async () => {
  for (const corrupt of [(rows: Reply[]) => { rows[0].id += 999; return rows; },
                        (rows: Reply[]) => { rows[0].id = rows[1].id; return rows; }]) {
    await fixture(corrupt, async provider => {
      const payload = [21, 22].map(id => ({
        id, jsonrpc: "2.0" as const, method: "eth_getBlockByNumber", params: [quantity(id), false],
      }));
      await assert.rejects(provider._send(payload), /response IDs/);
    });
  }
});

test("a growing confirmed head after a short range cannot skip intermediate blocks", async () => {
  const ranges: number[][] = [];
  const heads = [119, 119];
  await catchUpConfirmedRanges(100, 105, 5, async (from, to) => { ranges.push([from, to]); }, async () => heads.shift()!);
  assert.deepEqual(ranges, [[100, 104], [105, 105], [106, 110], [111, 115], [116, 119]]);
  await assert.rejects(catchUpConfirmedRanges(100, 105, 5, async () => { throw Error("failed write"); },
    async () => assert.fail("must not continue after a failed write")), /failed write/);
});
