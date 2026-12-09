import config from '../config/app.config';
import { indexCoverage, indexingOptions, verifyCoverageBoundary } from '../indexing/canonical';
import { verifyNetworkIdentity } from '../indexing/network-identity';
import { loadEpochRelease } from './epoch-release';
import blockchainService from './blockchain.service';
import { IndexedBlock, IndexerState, sequelize } from '../models/index.model';
import { Transaction } from 'sequelize';
import { AppError } from '../helpers/appError.helper';
import { legacyCursorKey } from '../indexing/canonical-range.persistence';

export async function getIndexingStatus() {
  try {
    return await readIndexingStatus();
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
  await verifyNetworkIdentity(provider,chainId,config.EXPECTED_GENESIS_HASH,release?.mainnetProfile);
  const head=await provider.getBlock('latest');
  if(!head?.hash)throw new AppError('Canonical head is unavailable',503);
  const progress=await sequelize.transaction({isolationLevel:Transaction.ISOLATION_LEVELS.REPEATABLE_READ},async transaction=>{
    const state=await IndexerState.findByPk('last_indexed_block',{transaction});
    const indexed=state?await IndexedBlock.findByPk(state.lastBlock,{transaction}):null;
    if(state&&!indexed)throw new AppError('Index watermark evidence is missing',503);
    const legacy=await IndexerState.findByPk(legacyCursorKey(config.INDEXER_START_BLOCK),{transaction});
    return {indexed:indexed?{number:indexed.blockNumber,hash:indexed.blockHash}:null,legacy:legacy?.lastBlock??null};
  });
  await verifyCoverageBoundary(progress.indexed,number=>provider.getBlock(number));
  await verifyCoverageBoundary({number:head.number,hash:head.hash},number=>provider.getBlock(number));
  return {...indexCoverage({scope:options.scope,fromBlock:config.INDEXER_START_BLOCK,head:head.number,confirmations:config.INDEXER_CONFIRMATIONS,
    indexedThroughBlock:progress.indexed?.number??null,legacyIndexedThroughBlock:progress.legacy}),chainId,headBlock:head.number,headHash:head.hash,observedAt:new Date().toISOString()};
}

export async function requireMainnetIndexReady() {
  if(Number(config.NETWORK_ID)!==1404)return;
  if((await getIndexingStatus()).status!=='ready')throw new AppError('Mainnet staking history is catching up. Current indexed balances are not yet available.',503);
}
