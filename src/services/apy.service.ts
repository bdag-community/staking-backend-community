import { ethers } from "ethers";
import { AppError } from "../helpers/appError.helper";
import config from "../config/app.config";
import { ApyResult } from "../interfaces/staking.interface";
import blockchainService from "./blockchain.service";
import logger from "../helpers/logger.helper";

const BLOCKS_PER_YEAR = 3600n * 24n * 365n;
const BLOCKS_PER_WEEK = 3600n * 24n * 7n;
const DEFAULT_MINER_SPLIT = 70n;
const MINER_SPLIT_CACHE_TTL_MS = 30 * 1000;
type GlobalTally = { currentBaseHash: string; lastBaseHash: string };

class ApyService {
  private minerSplitCache: { value: bigint; timestamp: number } | null = null;

  public async getGlobalTally(blockTag?: number): Promise<GlobalTally> {
    const slotCurrentTallyBase = ethers.zeroPadValue("0x02", 32);
    const slotLastTallyBase = ethers.zeroPadValue("0x03", 32);

    const [currentBaseHash, lastBaseHash] = await Promise.all([
      blockchainService.getStorage(
        config.CHAIN_TALLY_ADDRESS,
        slotCurrentTallyBase,
        blockTag,
      ),
      blockchainService.getStorage(
        config.CHAIN_TALLY_ADDRESS,
        slotLastTallyBase,
        blockTag,
      ),
    ]);

    return { currentBaseHash, lastBaseHash };
  }

  /**
   * Miner share (percent) of block rewards, read from the staking contract's
   * minerSplit() (storage slot 1, the value the consensus engine uses). Cached
   * for a short TTL so a batch of APY calculations costs a single RPC read;
   * only non-Mainnet networks may use a fallback after the cache expires.
   */
  public async getMinerSplit(blockTag?: number): Promise<bigint> {
    const now = Date.now();
    // A pinned portfolio must neither use nor populate the latest-value cache.
    if (
      blockTag === undefined &&
      this.minerSplitCache &&
      now - this.minerSplitCache.timestamp < MINER_SPLIT_CACHE_TTL_MS
    ) {
      return this.minerSplitCache.value;
    }

    try {
      const value = await blockchainService.getMinerSplit(blockTag);
      if (value > 100n) {
        throw new Error(`Unexpected minerSplit value: ${value.toString()}`);
      }
      if (blockTag === undefined) this.minerSplitCache = { value, timestamp: now };
      return value;
    } catch (error: any) {
      if (blockTag !== undefined || Number(config.NETWORK_ID) === 1404) {
        throw new AppError("The current mining reward split is unavailable. Please try again shortly.", 503);
      }
      const fallback = this.minerSplitCache?.value ?? DEFAULT_MINER_SPLIT;
      logger.warn("Failed to read minerSplit from contract, using fallback", {
        error: error.message,
        fallback: fallback.toString(),
      });
      return fallback;
    }
  }

  public async calculateApy(
    poolAddr: string,
    cachedBlock?: Pick<ethers.Block, 'number'> | null,
    cachedGlobalTally?: GlobalTally,
    cachedMinerSplit?: bigint,
    blockTag?: number,
  ): Promise<ApyResult> {
    try {
      if (blockTag !== undefined && (!Number.isSafeInteger(blockTag) || blockTag < 0)) {
        throw new Error("Invalid APY block");
      }
      const latestBlock =
        cachedBlock ?? (await (blockTag === undefined
          ? blockchainService.getLatestBlock()
          : blockchainService.getBlock(blockTag)));
      if (!latestBlock) throw new Error("Could not fetch latest block");
      if (blockTag !== undefined && latestBlock.number !== blockTag) {
        throw new Error("APY block does not match portfolio block");
      }

      // Constants from Consensus
      const subsidyReductionInterval = config.SUBSIDY_REDUCTION_INTERVAL;
      const blocksInEpoch = BigInt(latestBlock.number) % subsidyReductionInterval;
      const minerSplit = cachedMinerSplit ?? (await this.getMinerSplit(blockTag));
      const stakerSplit = 100n - minerSplit;

      const readTally = async (base: string): Promise<bigint> => {
        if (base === ethers.ZeroHash) return 0n;
        const slot = ethers.solidityPackedKeccak256(
          ["bytes32", "bytes32"], [ethers.zeroPadValue(poolAddr, 32), base],
        );
        const hex = await blockchainService.getStorage(config.CHAIN_TALLY_ADDRESS, slot, blockTag);
        if (blockTag !== undefined && !hex) throw new Error("Missing APY tally");
        return ethers.toBigInt(hex || "0x0");
      };
      const readTallies = async ({currentBaseHash, lastBaseHash}: GlobalTally): Promise<[bigint, bigint]> => {
        if (blockTag === undefined) return [await readTally(currentBaseHash), await readTally(lastBaseHash)];
        return Promise.all([
          readTally(currentBaseHash),
          blocksInEpoch < 500n ? readTally(lastBaseHash) : 0n,
        ]);
      };
      // With shared bases, all reads for this pool can leave in one RPC batch.
      // Outside the first 500 blocks the formula only uses the current tally.
      const [poolTotalAssets, poolTotalStaked, globalTally, tallies] = await Promise.all([
        blockchainService.getPoolTotalAssets(poolAddr, blockTag),
        blockchainService.getPoolTotalStaked(poolAddr, blockTag),
        cachedGlobalTally ?? this.getGlobalTally(blockTag),
        blockTag !== undefined && cachedGlobalTally ? readTallies(cachedGlobalTally) : undefined,
      ]);

      if (poolTotalAssets === 0n) {
        return {
          ...this.getDefaultApy(),
          totalStaked: ethers.formatEther(poolTotalStaked),
        };
      }

      const [currentTallyWei, lastTallyWei] = tallies ?? await readTallies(globalTally);

      let sampleRewards = currentTallyWei;
      let sampleBlocks = blocksInEpoch;

      if (blocksInEpoch < 500n && lastTallyWei > 0n) {
        sampleRewards = lastTallyWei;
        sampleBlocks = subsidyReductionInterval;
      }

      if (sampleBlocks === 0n) sampleBlocks = 1n;

      const grossRewardPerBlock = sampleRewards / sampleBlocks;
      const stakerTotalRewardPerBlock =
        (grossRewardPerBlock * stakerSplit) / 100n;

      const yearlyYield = stakerTotalRewardPerBlock * BLOCKS_PER_YEAR;
      const weeklyYield = stakerTotalRewardPerBlock * BLOCKS_PER_WEEK;

      const totalApyBasisPoints = (yearlyYield * 10000n) / poolTotalAssets;
      const weeklyApyBasisPoints = (weeklyYield * 1000000n) / poolTotalAssets;

      return {
        yearlyApy: Number(totalApyBasisPoints) / 100,
        weeklyApy: Number(weeklyApyBasisPoints) / 10000,
        totalStaked: ethers.formatEther(poolTotalStaked),
        yearlyYield: ethers.formatEther(yearlyYield),
        weeklyYield: ethers.formatEther(weeklyYield),
      };
    } catch (error: any) {
      logger.error(`Error calculating APY for pool ${poolAddr}:`, {
        error: error.message,
        stack: error.stack,
      });
      if (Number(config.NETWORK_ID) === 1404) {
        // A missing read cannot establish zero stake or zero yield. Never
        // include it in a cached aggregate or the wallet review.
        throw new AppError("Pool figures are temporarily unavailable. Please try again shortly.", 503);
      }
      return this.getDefaultApy();
    }
  }

  private getDefaultApy(): ApyResult {
    return {
      yearlyApy: 0,
      weeklyApy: 0,
      totalStaked: "0",
      yearlyYield: "0",
      weeklyYield: "0",
    };
  }
}

export default new ApyService();
