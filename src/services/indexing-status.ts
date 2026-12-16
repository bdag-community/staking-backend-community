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

export async function getIndexingStatus() {
  try {
    return await readIndexingStatus().catch(async error => {
      if (!(error instanceof ChangingHead) || Number(config.NETWORK_ID) !== 1404) throw error;
      // Resample past the provider's 250ms request cache. Never reuse an
      // earlier identity check, database cursor or unconfirmed header.
      logger.warn('Resampling Mainnet staking index', { reason: error.message });
      await sleep(350);
      return readIndexingStatus();
    });
  } catch (error) {
    // Readiness is unavailable when RPC/DB/header verification fails. Keep
    // explicit application statuses, and do not expose provider/SQL details.
    if (Number(config.NETWORK_ID) !== 1404 || error instanceof AppError) throw error;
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
    const legacy=await IndexerState.findByPk(legacyCursorKey(config.INDEXER_START_BLOCK),{transaction});
    return {indexed:indexed?{number:indexed.blockNumber,hash:indexed.blockHash}:null,legacy:legacy?.lastBlock??null};
  });
  // The two checks are independent. Do not expose a result until both
  // have passed. A bad indexed boundary still fails before sampling a tip.
  const [, head] = await Promise.all([
    verifyNetworkIdentity(provider, chainId, config.EXPECTED_GENESIS_HASH, release?.mainnetProfile),
    verifyCoverageBoundary(progress.indexed, number => provider.getBlock(number))
      .then(() => provider.getBlock('latest')),
  ]);
  if (!head?.hash) throw new AppError('Canonical head is unavailable', 503);
  if (chainId === 1404 && progress.indexed && progress.indexed.number > head.number - config.INDEXER_CONFIRMATIONS) {
    throw new ChangingHead('Head behind confirmation boundary');
  }
  const observed = await provider.getBlock(head.number);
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
