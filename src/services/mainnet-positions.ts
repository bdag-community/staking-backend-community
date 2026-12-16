import { ethers } from 'ethers';
import config from '../config/app.config';
import { abi } from '../contract/abi.contract';
import { AppError } from '../helpers/appError.helper';
import { mapBounded } from '../indexing/bounded-reads';
import governanceRepository from '../repositories/governance.repository';
import blockchainService from './blockchain.service';
import { getIndexingStatus } from './indexing-status';
import { createReadSingleFlight } from './read-single-flight';

// Each principal or yield lookup costs one call. The API transport
// accepts eight calls per HTTP batch and bounds concurrent batches.
export const POSITION_BATCH_SIZE = 8;
const staking = new ethers.Interface(abi);
const events = ['Staked', 'Redelegated', 'Unstaked'].map(name => staking.getEvent(name)!.topicHash);
export type PositionBlock = {
  headBlock: number;
  headHash: string;
  indexedThroughBlock: number;
  observedAt: string;
};
type Sources = Awaited<ReturnType<typeof loadSources>>;
const sourceReads = createReadSingleFlight<Sources>(
  12, 'Portfolio reads are busy. Please retry shortly.',
);
const principalReads = createReadSingleFlight<Awaited<ReturnType<typeof loadPrincipal>>>(
  12, 'Portfolio reads are busy. Please retry shortly.',
);

export async function verifyPositionHead(snapshot: PositionBlock) {
  // getBlock can return an ethers cache hit from before the position reads.
  const block = await blockchainService.getProvider().send('eth_getBlockByNumber', [
    ethers.toQuantity(snapshot.headBlock), false,
  ]);
  if (block?.number !== ethers.toQuantity(snapshot.headBlock) ||
      block?.hash?.toLowerCase() !== snapshot.headHash.toLowerCase()) {
    throw new AppError('The staking block changed during the read. Please retry.', 503);
  }
}

// Indexed events identify candidate pools. Bridge the unindexed tail at the
// verified head so that a new deposit is visible before history catches up.
// Neither the event amount nor an unconfirmed log is used as a balance.
async function loadSources(wallet: string, snapshot: PositionBlock) {
  const throughBlock = snapshot.indexedThroughBlock;
  const indexed = await governanceRepository.stakingSourcePools(wallet, throughBlock);
  const gap = snapshot.headBlock - indexed.blockNumber;
  if (indexed.blockNumber !== throughBlock || !Number.isSafeInteger(gap) || gap < config.INDEXER_CONFIRMATIONS || gap > 256 ||
      indexed.blockNumber < config.INDEXER_START_BLOCK) {
    throw new AppError('The staking index is catching up. Please retry.', 503);
  }

  return indexed;
}

async function loadPrincipal(wallet: string, snapshot: PositionBlock, indexed: Sources) {
  const provider = blockchainService.getProvider();
  const address = config.STAKING_CONTRACT_ADDRESS.toLowerCase();
  // Start only the first bounded batch from known pools while the recent
  // events load. No event-derived address is queried before validation.
  // Miners may hold principal in their own pool without a deposit event.
  const known = [...new Set([...indexed.pools, wallet])];
  const read = async (poolAddress: string) => ({
    poolAddress,
    amount: await blockchainService.getPoolStakerAmount(poolAddress, wallet, snapshot.headBlock),
  });
  const [boundary, logs, first] = await Promise.all([
    provider.getBlock(indexed.blockNumber),
    provider.getLogs({
      address, fromBlock: indexed.blockNumber + 1, toBlock: snapshot.headBlock,
      topics: [events, ethers.zeroPadValue(wallet, 32)],
    }),
    Promise.all(known.slice(0, POSITION_BATCH_SIZE).map(read)),
  ]);
  if (boundary?.hash?.toLowerCase() !== indexed.blockHash.toLowerCase()) {
    throw new AppError('The staking index changed during the read. Please retry.', 503);
  }

  const recent = new Map<string, number>();
  for (const log of logs) {
    const event = staking.parseLog(log);
    if (log.removed || log.address.toLowerCase() !== address ||
        !Number.isSafeInteger(log.blockNumber) || log.blockNumber <= indexed.blockNumber ||
        log.blockNumber > snapshot.headBlock || !event || !events.includes(event.topic) ||
        event.args.staker.toLowerCase() !== wallet) {
      throw new AppError('Unable to verify the latest staking events.', 503);
    }
    for (const pool of [event.args.pool, event.args.fromPool, event.args.toPool]) {
      if (!pool || pool === ethers.ZeroAddress) continue;
      const key = ethers.getAddress(pool).toLowerCase();
      recent.set(key, Math.max(log.blockNumber, recent.get(key) ?? -1));
    }
  }
  const newest = [...recent.keys()].sort((a,b) => recent.get(b)! - recent.get(a)! || b.localeCompare(a));
  // Retain newest-first order even when a pool is in both sources.
  const candidates = [...new Set([...newest, ...known])];
  const ready = new Map(first.map(row => [row.poolAddress, row]));
  const positions = await mapBounded(candidates, POSITION_BATCH_SIZE, async pool => ready.get(pool) ?? read(pool));
  return positions.filter(row => row.amount > 0n);
}

export async function getPositionBlock(): Promise<PositionBlock> {
  const status = await getIndexingStatus();
  if (status.status !== 'ready' || status.indexedThroughBlock === null) {
    throw new AppError('Mainnet staking history is catching up. Please retry shortly.', 503);
  }
  return {
    headBlock: status.headBlock,
    headHash: status.headHash,
    indexedThroughBlock: status.indexedThroughBlock,
    observedAt: status.observedAt,
  };
}

// Start discovery immediately. Unbonding and confirmed activity can load
// independently while principal is read. No result crosses a chain head.
export function startPositionRead(address: string, block: PositionBlock) {
  const wallet = ethers.getAddress(address).toLowerCase();
  const key = [wallet, block.headHash, block.indexedThroughBlock].join(':');
  const sources = sourceReads(key, () => loadSources(wallet, block));
  const positions = sources.then(indexed => principalReads(
    key + ':' + indexed.blockHash, () => loadPrincipal(wallet, block, indexed),
  ));
  return { ...block, sources, positions };
}

export type PositionRead = ReturnType<typeof startPositionRead>;
