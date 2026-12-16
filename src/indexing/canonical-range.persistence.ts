import { Transaction } from "sequelize";
import { PoolStatus } from "../constants";
import sequelize from "../models/db.model";
import { Activation, ContractEvent, Credential, CredentialPool, Epoch, GovernanceProposal, IndexedBlock, IndexerState, PoolAddress, PoolEpochStat } from "../models/index.model";
import StakingActivity from "../models/stakingActivity.model";
import type { CanonicalBlock } from "../repositories/governance.repository";
import { assertCanonicalRange, assertLegacyBackfillRange, CanonicalRangeObservation, LegacyBackfillRange } from "./canonical-range.validation";

export const legacyCursorKey = (activation: number): string => `legacy_events_before_${activation}`;

/** Historical legacy logs have a separate cursor and never certify the live reward index. */
export async function persistLegacyEventRange(range: LegacyBackfillRange): Promise<void> {
  assertLegacyBackfillRange(range);
  await sequelize.transaction(async (transaction) => {
    const key = legacyCursorKey(range.activationBlock);
    await IndexerState.findOrCreate({ where: { key }, defaults: { key, lastBlock: -1 }, transaction });
    const cursor = await IndexerState.findByPk(key, { transaction, lock: transaction.LOCK.UPDATE });
    if (!cursor) throw new Error("Legacy backfill cursor is missing");
    if (cursor.lastBlock >= range.toBlock) return;
    if (range.fromBlock !== cursor.lastBlock + 1) throw new Error("Legacy backfill range has a gap or overlaps the cursor");
    if (range.activities.length) {
      await StakingActivity.bulkCreate(range.activities as any[], {
        transaction,
        updateOnDuplicate: ["eventType", "stakerAddress", "poolAddress", "fromPoolAddress", "toPoolAddress", "amount", "rawAmount", "unbondingPayout", "unbondingPayoutRaw", "blockNumber", "timestamp", "contractVersion"],
        conflictAttributes: ["txHash", "logIndex", "contractVersion"],
      });
    }
    await cursor.update({ lastBlock: range.toBlock }, { transaction });
  });
}

export type RangeProjection =
  | { type: "credential"; data: Record<string, unknown> }
  | { type: "credentialPool"; data: Record<string, unknown> }
  | { type: "epoch"; data: Record<string, unknown> }
  | { type: "miner"; data: Record<string, unknown> }
  | { type: "activation"; data: Record<string, unknown> }
  | { type: "proposal"; data: Record<string, unknown> };

export interface CanonicalRange {
  watermark: number;
  blocks: CanonicalBlock[];
  previousBlock?: CanonicalBlock;
  observations: CanonicalRangeObservation[];
  pools: Array<{ address: string; blockNumber: number; timestamp: number }>;
  stakingActivities: Record<string, unknown>[];
  events: Record<string, unknown>[];
  projections: RangeProjection[];
}

/** Commit one confirmed range and its cursor together; callers may retry the whole range safely. */
export async function persistCanonicalRange(range: CanonicalRange): Promise<void> {
  assertCanonicalRange(range);
  await sequelize.transaction(async (transaction) => {
    if (range.stakingActivities.length) {
      const activities = range.stakingActivities.map(({ blockHash: _blockHash, ...activity }) => activity);
      await StakingActivity.bulkCreate(activities as any[], {
        transaction,
        updateOnDuplicate: ["eventType", "stakerAddress", "poolAddress", "amount", "rawAmount", "unbondingPayout", "unbondingPayoutRaw", "blockNumber", "timestamp", "contractVersion"],
        conflictAttributes: ["txHash", "logIndex", "contractVersion"],
      });
    }
    if (range.events.length) {
      await ContractEvent.bulkCreate(range.events as any[], {
        transaction,
        updateOnDuplicate: ["blockNumber", "blockHash", "contractAddress", "eventName", "payload"],
        conflictAttributes: ["txHash", "logIndex", "contractVersion"],
      });
    }
    for (const projection of range.projections) await applyProjection(projection, transaction);
    for (const pool of poolBounds(range.pools)) await updatePool(pool, transaction);
    await IndexedBlock.bulkCreate(range.blocks.map(block => ({
      blockNumber: block.number,
      blockHash: block.hash.toLowerCase(),
      parentHash: block.parentHash.toLowerCase(),
      timestamp: block.timestamp,
      miner: block.miner?.toLowerCase() ?? null,
    })), {
      transaction,
      conflictAttributes: ["blockNumber"],
      updateOnDuplicate: ["blockHash", "parentHash", "timestamp", "miner", "updatedAt"],
      returning: false,
    });
    await IndexerState.upsert({ key: "last_indexed_block", lastBlock: range.watermark }, { transaction });
  });
}

interface PoolBounds {
  address: string;
  firstSeenBlock: number;
  lastSeenBlock: number;
  lastSeenTimestamp: number;
}

// Lock each pool only once. The timestamp follows the highest block, even when block times tie or regress.
function poolBounds(pools: CanonicalRange["pools"]) {
  const byAddress = new Map<string, PoolBounds>();
  for (const { address: raw, blockNumber, timestamp } of pools) {
    const address = raw.toLowerCase();
    const pool = byAddress.get(address);
    if (!pool) {
      byAddress.set(address, { address, firstSeenBlock: blockNumber, lastSeenBlock: blockNumber, lastSeenTimestamp: timestamp });
      continue;
    }
    pool.firstSeenBlock = Math.min(pool.firstSeenBlock, blockNumber);
    if (pool.lastSeenBlock < blockNumber) {
      pool.lastSeenBlock = blockNumber;
      pool.lastSeenTimestamp = timestamp;
    }
  }
  return byAddress.values();
}

async function updatePool(pool: PoolBounds, transaction: Transaction): Promise<void> {
  const { address, lastSeenBlock, lastSeenTimestamp } = pool;
  const record = await PoolAddress.findByPk(address, { transaction, lock: transaction.LOCK.UPDATE });
  if (!record) {
    await PoolAddress.create({ ...pool, status: PoolStatus.ACTIVE }, { transaction });
  } else if (record.lastSeenBlock < lastSeenBlock) {
    await record.update({ lastSeenBlock, lastSeenTimestamp, status: PoolStatus.ACTIVE }, { transaction });
  }
}

async function applyProjection(projection: RangeProjection, transaction: Transaction): Promise<void> {
  const data = projection.data;
  if (projection.type === "credential") await Credential.upsert(data as any, { transaction });
  else if (projection.type === "credentialPool") await CredentialPool.upsert(data as any, { transaction });
  else if (projection.type === "epoch") await Epoch.upsert(data as any, { transaction });
  else if (projection.type === "miner") {
    await PoolEpochStat.findOrCreate({ where: { poolAddress: String(data.poolAddress), epoch: Number(data.epoch) }, defaults: data as any, transaction });
  } else if (projection.type === "activation") await Activation.upsert(data as any, { transaction });
  else {
    const proposalId = String(data.proposalId), contractVersion = String(data.contractVersion);
    const current = await GovernanceProposal.findOne({ where: { proposalId, contractVersion }, transaction, lock: transaction.LOCK.UPDATE });
    if (current) await current.update(data, { transaction });
    else await GovernanceProposal.create(data as any, { transaction });
  }
}
