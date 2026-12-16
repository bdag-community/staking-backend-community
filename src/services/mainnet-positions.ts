import { ethers } from 'ethers';
import config from '../config/app.config';
import { abi } from '../contract/abi.contract';
import { AppError } from '../helpers/appError.helper';
import { mapBounded } from '../indexing/bounded-reads';
import governanceRepository from '../repositories/governance.repository';
import blockchainService from './blockchain.service';
import { getIndexingStatus } from './indexing-status';
import { createReadSingleFlight } from './read-single-flight';

const staking = new ethers.Interface(abi);
const events = ['Staked', 'Redelegated', 'Unstaked'].map(name => staking.getEvent(name)!.topicHash);
type Snapshot = { headBlock: number; headHash: string };
const inFlight = createReadSingleFlight<Awaited<ReturnType<typeof loadPrincipal>>>(
  12, 'Portfolio reads are busy. Please retry shortly.',
);

export async function verifyPositionHead(snapshot: Snapshot) {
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
async function loadPrincipal(wallet: string, snapshot: Snapshot, throughBlock: number) {
  const indexed = await governanceRepository.stakingSourcePools(wallet, throughBlock);
  const provider = blockchainService.getProvider();
  const gap = snapshot.headBlock - indexed.blockNumber;
  if (indexed.blockNumber !== throughBlock || !Number.isSafeInteger(gap) || gap < config.INDEXER_CONFIRMATIONS || gap > 256 ||
      indexed.blockNumber < config.INDEXER_START_BLOCK) {
    throw new AppError('The staking index is catching up. Please retry.', 503);
  }

  const address = config.STAKING_CONTRACT_ADDRESS.toLowerCase();
  const [boundary, logs] = await Promise.all([
    provider.getBlock(indexed.blockNumber),
    provider.getLogs({
      address, fromBlock: indexed.blockNumber + 1, toBlock: snapshot.headBlock,
      topics: [events, ethers.zeroPadValue(wallet, 32)],
    }),
  ]);
  if (boundary?.hash?.toLowerCase() !== indexed.blockHash.toLowerCase()) {
    throw new AppError('The staking index changed during the read. Please retry.', 503);
  }

  // Consensus auto-stakes block rewards in the miner's own pool without
  // emitting a contract deposit. Always check that position as well.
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
  const candidates = new Set([...newest, ...indexed.pools, wallet]);
  const positions = await mapBounded([...candidates], 4, async poolAddress => ({
    poolAddress,
    amount: await blockchainService.getPoolStakerAmount(poolAddress, wallet, snapshot.headBlock),
  }));
  return { ...snapshot, positions: positions.filter(row => row.amount > 0n) };
}

export async function readMainnetPrincipal(address: string) {
  const wallet = ethers.getAddress(address).toLowerCase();
  // Every caller verifies readiness. Join only unfinished reads for this
  // wallet at this exact head. Nothing survives a new block or a reorg.
  const status = await getIndexingStatus();
  const through = status.indexedThroughBlock;
  if (status.status !== 'ready' || through === null) {
    throw new AppError('Mainnet staking history is catching up. Please retry shortly.', 503);
  }
  return inFlight([wallet, status.headHash, through].join(':'), () => loadPrincipal(wallet, {
    headBlock: status.headBlock, headHash: status.headHash,
  }, through));
}
