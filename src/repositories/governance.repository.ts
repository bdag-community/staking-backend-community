import { Op, QueryTypes, Transaction, type QueryInterface } from "sequelize";
import type { StakingScope } from "../services/mainnet-eligibility";
import { ethers } from "ethers";
import sequelize from "../models/db.model";
import {
  Activation, ContractEvent, Credential, CredentialPool, Epoch, GovernanceProposal,
  IndexedBlock, IndexerState, PoolEpochStat, PoolTerms, StrandedRepair, PoolRegistrationNonce, PoolAddress,
} from "../models/index.model";
import { AppError } from "../helpers/appError.helper";
import StakingActivity from "../models/stakingActivity.model";

// Sequelize v6 exposes quoteTable on the dialect generator at runtime.
// Resolve the actual model schemas, including isolated recovery/test schemas.
const tables = sequelize.getQueryInterface().queryGenerator as Pick<QueryInterface, "quoteTable">;

export interface CanonicalBlock {
  number: number;
  hash: string;
  parentHash: string;
  timestamp: number;
  miner: string | null;
}

export class GovernanceRepository {
  public async recordBlock(block: CanonicalBlock): Promise<void> {
    await IndexedBlock.upsert({
      blockNumber: block.number, blockHash: block.hash.toLowerCase(), parentHash: block.parentHash.toLowerCase(),
      timestamp: block.timestamp, miner: block.miner?.toLowerCase() ?? null,
    });
  }

  public async recentBlocks(limit: number): Promise<IndexedBlock[]> {
    return IndexedBlock.findAll({ order: [["blockNumber", "DESC"]], limit });
  }

  public async indexingBoundary(block:number):Promise<{number:number;hash:string}|null> {
    const row=await IndexedBlock.findOne({where:{blockNumber:block}});
    return row ? {number:row.blockNumber,hash:row.blockHash} : null;
  }

  /** Remove orphaned history, then replay retained events into every derived projection. */
  public async rollbackAbove(blockNumber: number): Promise<void> {
    await sequelize.transaction(async (transaction) => {
      const above = { blockNumber: { [Op.gt]: blockNumber } };
      await IndexedBlock.destroy({ where: { blockNumber: { [Op.gt]: blockNumber } }, transaction });
      await ContractEvent.destroy({ where: above, transaction });
      await StakingActivity.destroy({ where: above, transaction });
      await this.restoreCanonicalProjections(transaction, blockNumber);
      await this.restoreCanonicalPoolBounds(transaction, blockNumber);
      await IndexerState.upsert({ key: "last_indexed_block", lastBlock: Math.max(0, blockNumber) }, { transaction });
    });
  }

  private async restoreCanonicalProjections(transaction: Transaction, blockNumber: number): Promise<void> {
    const above = { blockNumber: { [Op.gt]: blockNumber } };
    // These rows have event-unique identities, so deleting only the orphan range preserves
    // their original contract kind without needing to infer it from an ABI version string.
    await Credential.destroy({ where: above, transaction });
    await CredentialPool.destroy({ where: above, transaction });
    await Epoch.destroy({ where: { finalizedBlock: { [Op.gt]: blockNumber } }, transaction });
    await PoolEpochStat.destroy({ where: { confirmedBlock: { [Op.gt]: blockNumber } }, transaction });
    // Proposal and activation rows are current-state projections. A later event can overwrite
    // an earlier retained state, so replay their retained event history in canonical order.
    await GovernanceProposal.destroy({ where: {}, transaction });
    await Activation.destroy({ where: {}, transaction });
    for await (const event of this.retainedProjectionEvents(transaction, blockNumber)) {
      const payload = event.payload as Record<string, string>;
      // Event names overlap between GovernanceHub release notices and Governor lifecycle events.
      // Only the latter may rebuild the Governor projection after a rollback.
      if (payload.__contractKind !== "governance") continue;
      const proposalId = payload.proposalId ?? payload.id;
      if (event.eventName === "Armed") {
        await Activation.upsert({ key: "current", armed: true, armedAt: Number(payload.timestamp), observedBlock: event.blockNumber }, { transaction });
      } else if (event.eventName === "Disarmed") {
        await Activation.upsert({ key: "current", armed: false, armedAt: null, observedBlock: event.blockNumber }, { transaction });
      } else if (event.eventName === "ProposalCreated" && proposalId) {
        await GovernanceProposal.upsert({ proposalId, contractVersion: event.contractVersion, status: "created", proposer: String(payload.proposer).toLowerCase(), blockNumber: event.blockNumber, metadata: payload } as any, { transaction });
      } else if ((event.eventName === "ProposalExecuted" || event.eventName === "ProposalCanceled") && proposalId) {
        const proposal = await GovernanceProposal.findOne({ where: { proposalId, contractVersion: event.contractVersion }, transaction, lock: transaction.LOCK.UPDATE });
        const status = event.eventName === "ProposalExecuted" ? "executed" : "canceled";
        if (proposal) await proposal.update({ status, blockNumber: event.blockNumber, metadata: payload }, { transaction });
        else await GovernanceProposal.create({ proposalId, contractVersion: event.contractVersion, status, proposer: null, blockNumber: event.blockNumber, metadata: payload } as any, { transaction });
      }
    }
  }

  private async *retainedProjectionEvents(transaction: Transaction, blockNumber: number) {
    // A transaction-local cursor streams one ordered scan. Rollback also closes
    // it automatically if applying a projection fails part-way through replay.
    const events = tables.quoteTable(ContractEvent.getTableName());
    await sequelize.query(`DECLARE retained_projection_events NO SCROLL CURSOR FOR
      SELECT "eventName", "payload", "blockNumber", "contractVersion" FROM ${events}
      WHERE "blockNumber" <= $1 AND "payload"->>'__contractKind' = 'governance'
        AND "eventName" IN ('Armed','Disarmed','ProposalCreated','ProposalExecuted','ProposalCanceled')
      ORDER BY "blockNumber", "logIndex", "id"`, { bind: [blockNumber], transaction });
    type Event = Pick<ContractEvent, "eventName" | "payload" | "blockNumber" | "contractVersion">;
    while (true) {
      const batch = await sequelize.query<Event>("FETCH FORWARD 128 FROM retained_projection_events",
        { type: QueryTypes.SELECT, transaction });
      yield* batch;
      if (batch.length < 128) break;
    }
    await sequelize.query("CLOSE retained_projection_events", { transaction });
  }

  private async restoreCanonicalPoolBounds(transaction: Transaction, blockNumber: number): Promise<void> {
    // Keep all retained headers in Postgres. Timestamps may regress, so join
    // the last height back to its header rather than taking MAX(timestamp).
    const blocks = tables.quoteTable(IndexedBlock.getTableName());
    const pools = tables.quoteTable(PoolAddress.getTableName());
    await sequelize.query(`
      WITH bounds AS (
        SELECT lower("miner") AS miner, min("blockNumber") AS first_seen, max("blockNumber") AS last_seen
        FROM ${blocks}
        WHERE "blockNumber" <= $1 AND "miner" IS NOT NULL AND "miner" <> '' AND lower("miner") <> $2
        GROUP BY lower("miner")
      ), restored AS (
        UPDATE ${pools} AS p
           SET "firstSeenBlock" = b.first_seen, "lastSeenBlock" = b.last_seen,
               "lastSeenTimestamp" = tail."timestamp", "updatedAt" = CURRENT_TIMESTAMP
          FROM bounds AS b JOIN ${blocks} AS tail ON tail."blockNumber" = b.last_seen
         WHERE lower(p."address") = b.miner
           AND (p."firstSeenBlock", p."lastSeenBlock", p."lastSeenTimestamp")
             IS DISTINCT FROM (b.first_seen, b.last_seen, tail."timestamp")
      )
      DELETE FROM ${pools} AS p
       WHERE p."firstSeenBlock" > $1
         AND NOT EXISTS (SELECT 1 FROM bounds AS b WHERE b.miner = lower(p."address"))
    `, { bind: [blockNumber, ethers.ZeroAddress], transaction });
  }

  public async replaceEvents(events: Array<Record<string, unknown>>): Promise<void> {
    if (events.length === 0) return;
    await ContractEvent.bulkCreate(events as any[], {
      updateOnDuplicate: ["blockNumber", "blockHash", "contractAddress", "eventName", "payload"],
      conflictAttributes: ["txHash", "logIndex", "contractVersion"],
    });
  }

  public async recordCredential(data: Record<string, unknown>): Promise<void> {
    await Credential.upsert(data as any);
  }
  public async recordCredentialPool(data: Record<string, unknown>): Promise<void> { await CredentialPool.upsert(data as any); }

  public async finalizeEpoch(epoch: number, eligibleTotal: string, minerCount: number, finalizedBlock: number): Promise<void> {
    await Epoch.upsert({ epoch, finalized: true, eligibleTotal, minerCount, finalizedBlock });
  }

  public async registerMiner(epoch: number, miner: string, blockNumber: number): Promise<void> {
    await PoolEpochStat.findOrCreate({
      where: { poolAddress: miner.toLowerCase(), epoch },
      defaults: { poolAddress: miner.toLowerCase(), epoch, blocks: 0, rewardTally: "0", confirmedBlock: blockNumber } as any,
    });
  }

  public async upsertProposal(data: Record<string, unknown>): Promise<void> { await GovernanceProposal.upsert(data as any); }

  public async setActivation(armed: boolean, armedAt: number | null, observedBlock: number): Promise<void> {
    await Activation.upsert({ key: "current", armed, armedAt, observedBlock });
  }

  /** Revalidate the frozen snapshot without loading its source rows again. */
  public async eligibilityBoundary(blockNumber: number, confirmedHead: number): Promise<string | null> {
    return sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.REPEATABLE_READ }, async transaction => {
      const [watermark, latest, original] = await Promise.all([
        IndexerState.findByPk("last_indexed_block", { transaction }),
        IndexedBlock.findOne({ where: { blockNumber: { [Op.lte]: confirmedHead } }, order: [["blockNumber", "DESC"]], transaction }),
        IndexedBlock.findOne({ where: { blockNumber }, transaction }),
      ]);
      if (!watermark || !latest || Number(watermark.lastBlock) < latest.blockNumber || confirmedHead - latest.blockNumber > 200) {
        throw new AppError("Indexed eligibility evidence is not caught up", 503);
      }
      return original?.blockHash ?? null;
    });
  }

  /** Canonical, indexed additions to the immutable private-fixture census. */
  public async eligibilityCensus(epoch: number, confirmedHead: number, scope?: StakingScope): Promise<{ blockNumber: number; blockHash: string; miningSources: string[]; stakingSources: string[]; stakingSourcePools: Array<{ wallet: string; pool: string }>; delegationSources: { mining: string[]; staking: string[] } }> {
    return sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.REPEATABLE_READ }, async transaction => {
      const [watermark, canonicalBlock] = await Promise.all([
        IndexerState.findByPk("last_indexed_block", { transaction }),
        IndexedBlock.findOne({ where: { blockNumber: { [Op.lte]: confirmedHead } }, order: [["blockNumber", "DESC"]], transaction }),
      ]);
      if (!watermark || !canonicalBlock || !/^0x[0-9a-fA-F]{64}$/.test(canonicalBlock.blockHash) || confirmedHead - canonicalBlock.blockNumber > 200) throw new AppError("Indexed eligibility evidence is not caught up", 503);
      const throughBlock = canonicalBlock.blockNumber;
      const [credentials, pools, observedMiners, activities, delegations] = await Promise.all([
        Credential.findAll({ where: { credentialEpoch: epoch, blockNumber: { [Op.lte]: throughBlock } }, attributes: ["wallet", "kind"], transaction }),
        CredentialPool.findAll({ where: { blockNumber: { [Op.lte]: throughBlock } }, attributes: ["wallet", "poolAddress", "kind"], transaction }),
        PoolAddress.findAll({ where: { firstSeenBlock: { [Op.lte]: throughBlock } }, attributes: ["address"], transaction }),
        StakingActivity.findAll({ where: scope
          ? { contractVersion: scope.version, blockNumber: { [Op.between]: [scope.activationBlock, throughBlock] } }
          : { blockNumber: { [Op.lte]: throughBlock } }, attributes: ["stakerAddress", "poolAddress", "fromPoolAddress", "toPoolAddress"], transaction }),
        ContractEvent.findAll({ where: { eventName: "DelegationChanged", blockNumber: { [Op.lte]: throughBlock } }, attributes: ["payload"], transaction }),
      ]);
      if (Number(watermark.lastBlock) < throughBlock) throw new AppError("Indexed eligibility evidence is not caught up", 503);
      const output = { miningSources: new Set<string>(), stakingSources: new Set<string>(), stakingSourcePools: new Map<string, { wallet: string; pool: string }>(), delegationSources: { mining: new Set<string>(), staking: new Set<string>() } };
      const address = (value: string, message: string) => {
        if (!ethers.isAddress(value)) throw new AppError(message, 503);
        return ethers.getAddress(value).toLowerCase();
      };
      const add = (kind: string, value: string, target: Set<string>) => {
        if (kind !== "miningCredential" && kind !== "stakingCredential") throw new AppError("Indexed eligibility contract kind is invalid", 503);
        target.add(address(value, "Indexed eligibility identity is invalid"));
      };
      const addStakingPool = (wallet: string, pool: string) => {
        const normalizedWallet = address(wallet, "Indexed staking source identity is invalid");
        const normalizedPool = address(pool, "Indexed staking pool identity is invalid");
        output.stakingSources.add(normalizedWallet);
        output.stakingSourcePools.set(`${normalizedWallet}:${normalizedPool}`, { wallet: normalizedWallet, pool: normalizedPool });
      };
      for (const row of credentials) add(row.kind, row.wallet, row.kind === "miningCredential" ? output.miningSources : output.stakingSources);
      // Coinbase recipients are discovered from canonical headers. Claiming a
      // receipt or registering with a keeper is never required for inclusion.
      for (const row of observedMiners) {
        const operator = address(row.address, "Indexed coinbase identity is invalid");
        output.miningSources.add(operator);
        // Locked operator auto-stake has no user Staked event. Include its
        // self-pool; only the fixed-block native earned-reward read grants votes.
        addStakingPool(operator, operator);
      }
      for (const row of pools) {
        if (row.kind === "stakingCredential") addStakingPool(row.wallet, row.poolAddress);
        else add(row.kind, row.wallet, output.miningSources);
      }
      // Do not filter by event type or remaining principal: source-epoch reward
      // history survives withdrawal and migration, including both pool endpoints.
      for (const row of activities) {
        for (const pool of [row.poolAddress, row.fromPoolAddress, row.toPoolAddress]) {
          if (pool && pool.toLowerCase() !== ethers.ZeroAddress) addStakingPool(row.stakerAddress, pool);
        }
      }
      for (const row of delegations) {
        const payload = row.payload as Record<string, string>;
        const kind = payload.__contractKind;
        const effectiveEpoch = Number(payload.effectiveCredentialEpoch);
        if (!Number.isSafeInteger(effectiveEpoch) || (kind !== "miningCredential" && kind !== "stakingCredential")) throw new AppError("Indexed delegation evidence is invalid", 503);
        // A scheduled change is valid evidence, but cannot affect this older credential epoch.
        if (effectiveEpoch > epoch) continue;
        const target = kind === "miningCredential" ? output.delegationSources.mining : output.delegationSources.staking;
        add(kind, payload.account, target);
        add(kind, payload.newDelegate, target);
      }
      return {
        blockNumber: throughBlock, blockHash: canonicalBlock.blockHash.toLowerCase(),
        miningSources: [...output.miningSources].sort(), stakingSources: [...output.stakingSources].sort(),
        stakingSourcePools: [...output.stakingSourcePools.values()].sort((a, b) => `${a.wallet}:${a.pool}`.localeCompare(`${b.wallet}:${b.pool}`)),
        delegationSources: { mining: [...output.delegationSources.mining].sort(), staking: [...output.delegationSources.staking].sort() },
      };
    });
  }

  public async getEpoch(epoch: number): Promise<Epoch | null> { return Epoch.findByPk(epoch); }
  public async stakingSourcePools(wallet:string, throughBlock?:number):Promise<{blockNumber:number;blockHash:string;pools:string[]}> {
    return sequelize.transaction({isolationLevel:Transaction.ISOLATION_LEVELS.REPEATABLE_READ},async transaction=>{
      const watermark=await IndexerState.findByPk('last_indexed_block',{transaction});
      if(!watermark)throw new AppError('Voting source index is not available',503);
      // Portfolio reads pin the cursor verified before this transaction.
      // A worker may have advanced meanwhile. Never read past that cursor.
      const block = throughBlock ?? watermark.lastBlock;
      if (!Number.isSafeInteger(block) || block < 0 || block > watermark.lastBlock) {
        throw new AppError('The staking index changed during the read. Please retry.', 503);
      }
      const boundary=await IndexedBlock.findByPk(block,{transaction});
      if(!boundary)throw new AppError('Voting source index boundary is not available',503);
      const normalized=ethers.getAddress(wallet).toLowerCase();
      const [activities,operator]=await Promise.all([
        StakingActivity.findAll({where:{stakerAddress:normalized,blockNumber:{[Op.lte]:boundary.blockNumber}},attributes:['poolAddress','fromPoolAddress','toPoolAddress','blockNumber'],transaction}),
        PoolAddress.findOne({where:{address:normalized,firstSeenBlock:{[Op.lte]:boundary.blockNumber}},transaction}),
      ]);
      // Do not filter by remaining stake: completed source-epoch rewards survive an exit.
      // Portfolio withdrawals consume recent pools first. Preserve the
      // existing activity ordering and the voting reader's default ordering.
      const lastActivity = new Map<string, number>();
      if (operator) lastActivity.set(normalized, -1);
      for (const activity of activities) {
        for (const value of [activity.poolAddress, activity.fromPoolAddress, activity.toPoolAddress]) {
          if (!value || value === ethers.ZeroAddress) continue;
          if (!ethers.isAddress(value)) throw new AppError('Indexed voting pool is invalid',503);
          const pool = ethers.getAddress(value).toLowerCase();
          lastActivity.set(pool, Math.max(lastActivity.get(pool) ?? -1, activity.blockNumber));
        }
      }
      const pools = [...lastActivity.keys()];
      if (throughBlock === undefined) pools.sort();
      else pools.sort((a,b) => lastActivity.get(b)! - lastActivity.get(a)! || b.localeCompare(a));
      return {blockNumber:boundary.blockNumber,blockHash:boundary.blockHash,pools};
    });
  }
  public async getActivation(): Promise<Activation | null> { return Activation.findByPk("current"); }
  public async getCredentials(wallet: string): Promise<Credential[]> {
    return Credential.findAll({ where: { wallet: ethers.getAddress(wallet).toLowerCase() }, order: [["credentialEpoch", "DESC"], ["blockNumber", "DESC"]] });
  }
  public async getCredentialPools(wallet: string): Promise<CredentialPool[]> { return CredentialPool.findAll({ where: { wallet: ethers.getAddress(wallet).toLowerCase() }, order: [["blockNumber", "ASC"]] }); }
  public async getRepair(wallet: string): Promise<StrandedRepair | null> { return StrandedRepair.findByPk(ethers.getAddress(wallet).toLowerCase()); }
  public async getPoolTerms(address: string): Promise<PoolTerms | null> { return PoolTerms.findByPk(ethers.getAddress(address).toLowerCase()); }

  public async upsertPoolTerms(data: Record<string, unknown>): Promise<PoolTerms> {
    return sequelize.transaction(async transaction => {
      // Serialize updates against the existing pool row, including its first metadata registration.
      const pool = await PoolAddress.findByPk(String(data.poolAddress), {transaction,lock:transaction.LOCK.UPDATE});
      if (!pool) throw new AppError("Confirmed pool is no longer indexed",404);
      const prior = await PoolTerms.findByPk(String(data.poolAddress),{transaction});
      if (prior && Number(data.issuedAt) <= Number(prior.issuedAt)) throw new AppError("A newer registration already exists; stale signature rejected",409);
      await PoolRegistrationNonce.create({poolAddress:data.poolAddress,nonce:data.registrationNonce},{transaction});
      const [record] = await PoolTerms.upsert(data as any,{returning:true,transaction});
      await pool.update({name:String(data.name),subtitle:String(data.subtitle ?? ""),tags:data.tags as string[],tagsUpdatedAt:new Date()},{transaction});
      return record;
    });
  }

  public async hasRegistrationNonce(nonce: string, poolAddress?: string): Promise<boolean> {
    return Boolean(await PoolRegistrationNonce.findOne({where:{nonce,...(poolAddress?{poolAddress}: {})}}));
  }

  public async legacyActivity(wallet: string, contractVersion: string): Promise<StakingActivity[]> {
    return StakingActivity.findAll({ where: { stakerAddress: ethers.getAddress(wallet).toLowerCase(), contractVersion }, order: [["blockNumber", "DESC"], ["logIndex", "DESC"]] });
  }
}

export default new GovernanceRepository();
