import '../helpers/ethers-fetch.helper';
import { initDB, sequelize } from '../models/index.model';
import indexer from '../workers/indexer.worker';
import logger from '../helpers/logger.helper';

async function main(): Promise<void> {
  try {
    await initDB();
    await indexer.backfillLegacyHistory(Number(process.env.LEGACY_BACKFILL_BATCH_SIZE ?? '10000'));
    logger.info('Pre-activation Legacy event import completed');
  } catch (error) {
    logger.error('Legacy event import stopped; the last committed range can be resumed', { error: String(error) });
    process.exitCode = 1;
  } finally {
    await sequelize.close();
  }
}

void main();
