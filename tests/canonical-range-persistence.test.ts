import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { type CanonicalRange, persistCanonicalRange } from "../src/indexing/canonical-range.persistence";
import { IndexedBlock, IndexerState, PoolAddress, sequelize } from "../src/models/index.model";

const range: CanonicalRange = {
  watermark: 13,
  blocks: [
    { number: 10, hash: "0xA", parentHash: "0x9", timestamp: 140, miner: "0xAA" },
    { number: 11, hash: "0xB", parentHash: "0xA", timestamp: 120, miner: "0xBb" },
    { number: 12, hash: "0xC", parentHash: "0xB", timestamp: 110, miner: "0xaa" },
    { number: 13, hash: "0xD", parentHash: "0xC", timestamp: 130, miner: null },
  ],
  pools: [
    { address: "0xAA", blockNumber: 10, timestamp: 140 },
    { address: "0xBb", blockNumber: 11, timestamp: 120 },
    { address: "0xaa", blockNumber: 12, timestamp: 110 },
  ],
  stakingActivities: [], observations: [], events: [], projections: [],
};

function mockRange(t: TestContext) {
  const transaction = { LOCK: { UPDATE: "UPDATE" } };
  t.mock.method(sequelize, "transaction", async (run) => run(transaction));
  t.mock.method(IndexedBlock, "upsert", async () => assert.fail("expected one bulk insert"));
  const headers = t.mock.method(IndexedBlock, "bulkCreate", async () => []);
  const cursor = t.mock.method(IndexerState, "upsert", async () => {});
  return { transaction, headers, cursor };
}

test("persist normalized headers together and update each pool once in the same transaction", async t => {
  const { transaction, headers, cursor } = mockRange(t);
  const update = t.mock.fn(async () => {});
  const lookup = t.mock.method(PoolAddress, "findByPk", async (address) => address === "0xbb"
    ? { firstSeenBlock: 1, lastSeenBlock: 6, name: "existing", update } : null);
  const create = t.mock.method(PoolAddress, "create", async () => {});
  await persistCanonicalRange({ ...range, pools: [...range.pools].reverse() });

  assert.equal(lookup.mock.callCount(), 2);
  for (const call of lookup.mock.calls) assert.deepEqual(call.arguments[1], { transaction, lock: "UPDATE" });
  assert.equal(create.mock.callCount(), 1);
  assert.deepEqual(create.mock.calls[0].arguments, [
    { address: "0xaa", firstSeenBlock: 10, lastSeenBlock: 12, lastSeenTimestamp: 110, status: "active" },
    { transaction },
  ]);
  assert.equal(update.mock.callCount(), 1);
  assert.deepEqual(update.mock.calls[0].arguments, [
    { lastSeenBlock: 11, lastSeenTimestamp: 120, status: "active" }, { transaction },
  ]);
  assert.equal(headers.mock.callCount(), 1);
  const [rows, options] = headers.mock.calls[0].arguments;
  assert.deepEqual(rows, range.blocks.map(b => ({
    blockNumber: b.number, blockHash: b.hash.toLowerCase(), parentHash: b.parentHash.toLowerCase(),
    timestamp: b.timestamp, miner: b.miner?.toLowerCase() ?? null,
  })));
  assert.equal(options?.transaction, transaction);
  assert.equal(options?.returning, false);
  assert.deepEqual(options?.conflictAttributes, ["blockNumber"]);
  assert.deepEqual(options?.updateOnDuplicate, ["blockHash", "parentHash", "timestamp", "miner", "updatedAt"]);
  assert.deepEqual(cursor.mock.calls[0].arguments, [{ key: "last_indexed_block", lastBlock: 13 }, { transaction }]);
});

test("the highest block selects the timestamp even if a previous block had a later clock", async t => {
  mockRange(t);
  const update = t.mock.fn(async () => {});
  t.mock.method(PoolAddress, "findByPk", async () => ({ firstSeenBlock: 2, lastSeenBlock: 8, update }));
  await persistCanonicalRange({ ...range, pools: [range.pools[0], range.pools[2]] });
  assert.equal(update.mock.callCount(), 1);
  assert.deepEqual(update.mock.calls[0].arguments[0], {
    lastSeenBlock: 12, lastSeenTimestamp: 110, status: "active",
  });
});

test("replayed and older observations leave pool metadata, status and last seen time unchanged", async t => {
  mockRange(t);
  const update = t.mock.fn(async () => assert.fail("must not overwrite newer or equal observations"));
  t.mock.method(PoolAddress, "findByPk", async () => ({ lastSeenBlock: 12, status: "inactive", update }));
  await persistCanonicalRange(range);
  assert.equal(update.mock.callCount(), 0);
});

test("invalid parents fail before writes and a failed batch cannot advance the cursor", async t => {
  const { headers, cursor } = mockRange(t);
  await assert.rejects(persistCanonicalRange({ ...range, blocks: range.blocks.slice().reverse() }), /parent mismatch/);
  assert.equal(headers.mock.callCount(), 0);
  headers.mock.mockImplementation(async () => { throw new Error("batch failed"); });
  await assert.rejects(persistCanonicalRange({ ...range, pools: [] }), /batch failed/);
  assert.equal(cursor.mock.callCount(), 0);
});
