import { setTimeout as sleep } from 'node:timers/promises';
import config from '../config/app.config';
import logger from '../helpers/logger.helper';
import { indexCoverage, indexingOptions, verifyCoverageBoundary } from '../indexing/canonical';
import { verifyNetworkIdentity } from '../indexing/network-identity';
import { loadEpochRelease } from './epoch-release';
import blockchainService from './blockchain.service';
import { IndexedBlock, IndexerState, sequelize } from '../models/index.model';
import { Transaction } from 'sequelize';
import { AppError } from '../helpers/appError.helper';
import { legacyCursorKey } from '../indexing/canonical-range.persistence';

class ChangingHead extends Error {}
const MAX_SAMPLES = 3;
const RESAMPLE_MS = 350;
const STATUS_BUDGET_MS = 6_000;
const validHash = (value: unknown) => typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value);

export async function getIndexingStatus() {
  if (Number(config.NETWORK_ID) !== 1404) return readIndexingStatus();
  const deadline = performance.now() + STATUS_BUDGET_MS;
  try {
    for (let attempt = 1; ; attempt++) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Error('Index verification deadline reached');
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          readIndexingStatus(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Index verification deadline reached')), remaining);
          }),
        ]);
        if (performance.now() >= deadline) throw new Error('Index verification deadline reached');
        return result;
      } catch (error) {
        if (!(error instanceof ChangingHead) || attempt >= MAX_SAMPLES ||
            performance.now() + RESAMPLE_MS >= deadline) throw error;
        logger.warn('Resampling Mainnet staking index', { reason: error.message, attempt });
      } finally {
        clearTimeout(timer);
      }
      // Outlive the provider cache. Each sample verifies the profile, identity,
      // database watermark and canonical tip again, with no overlapping retries.
      await sleep(RESAMPLE_MS);
    }
  } catch (error) {
    // Readiness is unavailable when RPC/DB/header verification fails. Keep
    // explicit application statuses, and do not expose provider/SQL details.
    if (error instanceof AppError) throw error;
    throw new AppError('Mainnet staking index verification is temporarily unavailable. Please try again shortly.', 503);
  }
}

async function readIndexingStatus() {
  const chainId=Number(config.NETWORK_ID),provider=blockchainService.getProvider();
  const options=indexingOptions({chainId,scope:config.INDEXER_HISTORY_SCOPE,fromBlock:config.INDEXER_START_BLOCK,
    confirmations:config.INDEXER_CONFIRMATIONS,batchSize:config.INDEXER_BATCH_SIZE,concurrency:config.INDEXER_BLOCK_CONCURRENCY});
  const release=chainId===1404?await loadEpochRelease(config.GOVERNANCE_FIXTURE_MANIFEST_PATH,config.GOVERNANCE_FIXTURE_MANIFEST_HASH,chainId):null;
  const progress=await sequelize.transaction({isolationLevel:Transaction.ISOLATION_LEVELS.REPEATABLE_READ},async transaction=>{
    const state=await IndexerState.findByPk('last_indexed_block',{transaction});
    const indexed=state?await IndexedBlock.findByPk(state.lastBlock,{transaction}):null;
    if(state&&!indexed)throw new AppError('Index watermark evidence is missing',503);
    if (chainId === 1404 && indexed && (indexed.blockNumber !== state?.lastBlock ||
        !Number.isSafeInteger(indexed.blockNumber) || indexed.blockNumber < 0 || !validHash(indexed.blockHash)))
      throw new AppError('Index watermark evidence is invalid', 503);
    const legacy=await IndexerState.findByPk(legacyCursorKey(config.INDEXER_START_BLOCK),{transaction});
    return {indexed:indexed?{number:indexed.blockNumber,hash:indexed.blockHash}:null,legacy:legacy?.lastBlock??null};
  });
  // The two checks are independent. Do not expose a result until both
  // have passed. A bad indexed boundary still fails before sampling a tip.
  const [, head] = await Promise.all([
    verifyNetworkIdentity(provider, chainId, config.EXPECTED_GENESIS_HASH, release?.mainnetProfile),
    verifyCoverageBoundary(progress.indexed, async number => {
      const block = await provider.getBlock(number);
      if (chainId === 1404 && block?.number !== number)
        throw new AppError('Canonical watermark block is missing or invalid', 503);
      return block;
    })
      .then(() => provider.getBlock('latest')),
  ]);
  if (!head?.hash) throw new AppError('Canonical head is unavailable', 503);
  if (chainId === 1404) {
    if (!Number.isSafeInteger(head.number) || head.number < 0 || !validHash(head.hash))
      throw new AppError('Canonical head is invalid', 503);
    if (progress.indexed && progress.indexed.number > head.number - config.INDEXER_CONFIRMATIONS)
      throw new ChangingHead('Head behind confirmation boundary');
  }
  const observed = await provider.getBlock(head.number);
  // During a tip replacement an otherwise valid height can disappear. Like a
  // changed hash, that permits a fresh sample, never acceptance of this one.
  if (chainId === 1404 && observed === null) throw new ChangingHead('Head no longer available');
  if (chainId === 1404 && (observed?.number !== head.number || !validHash(observed.hash)))
    throw new AppError('Canonical head evidence is invalid', 503);
  if (observed?.hash?.toLowerCase() !== head.hash.toLowerCase()) {
    throw new ChangingHead('Head changed during verification');
  }
  return {...indexCoverage({scope:options.scope,fromBlock:config.INDEXER_START_BLOCK,head:head.number,confirmations:config.INDEXER_CONFIRMATIONS,
    indexedThroughBlock:progress.indexed?.number??null,legacyIndexedThroughBlock:progress.legacy}),chainId,headBlock:head.number,headHash:head.hash,observedAt:new Date().toISOString()};
}

export async function requireMainnetIndexReady() {
  if(Number(config.NETWORK_ID)!==1404)return;
  if((await getIndexingStatus()).status!=='ready')throw new AppError('Mainnet staking history is catching up. Current indexed balances are not yet available.',503);
}
