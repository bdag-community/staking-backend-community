export interface CanonicalRangeBlock {
  number: number;
  hash: string;
  parentHash: string;
}

export interface CanonicalRangeObservation {
  blockNumber: number;
  blockHash: string;
}

export interface LegacyBackfillRange {
  fromBlock:number;toBlock:number;activationBlock:number;tailBefore:string;tailAfter:string;
  blocks:readonly {number:number;hash:string}[];
  observations:readonly CanonicalRangeObservation[];
  activities:Record<string,unknown>[];
}

export function assertLegacyBackfillRange(range:LegacyBackfillRange) {
  if(!Number.isSafeInteger(range.fromBlock)||!Number.isSafeInteger(range.toBlock)||range.fromBlock<0||range.toBlock<range.fromBlock||range.toBlock>=range.activationBlock)throw Error('Invalid legacy backfill range');
  if(!/^0x[0-9a-f]{64}$/i.test(range.tailBefore)||range.tailBefore.toLowerCase()!==range.tailAfter.toLowerCase())throw Error('Legacy backfill tail changed during collection');
  const headers=new Map(range.blocks.map(block=>[block.number,block.hash.toLowerCase()]));
  const observed=new Set<number>();
  for(const log of range.observations){
    if(log.blockNumber<range.fromBlock||log.blockNumber>range.toBlock||headers.get(log.blockNumber)!==log.blockHash.toLowerCase())throw Error('Legacy event is not on the canonical branch');
    observed.add(log.blockNumber);
  }
  for(const activity of range.activities)if(activity.contractVersion!=='v1'||typeof activity.blockNumber!=='number'||!observed.has(activity.blockNumber))throw Error('Non-legacy or unverified activity in backfill');
}

export interface CanonicalRangeForValidation {
  blocks: readonly CanonicalRangeBlock[];
  observations: readonly CanonicalRangeObservation[];
  previousBlock?: CanonicalRangeBlock;
}

const sameHash = (left: string, right: string): boolean => left.toLowerCase() === right.toLowerCase();

/** Reject a mixed-branch range before any of its rows can be persisted. */
export function assertCanonicalRange(range: CanonicalRangeForValidation): void {
  if (range.blocks.length === 0) throw new Error("Canonical range has no blocks");
  for (let index = 0; index < range.blocks.length; index++) {
    const block = range.blocks[index];
    if (!Number.isSafeInteger(block.number) || block.number < 0 || !block.hash || !block.parentHash) {
      throw new Error("Canonical range contains an invalid block");
    }
    const prior = index === 0 ? range.previousBlock : range.blocks[index - 1];
    if (!prior) continue;
    if (block.number !== prior.number + 1 || !sameHash(block.parentHash, prior.hash)) {
      throw new Error(`Canonical parent mismatch at block ${block.number}`);
    }
  }
  const hashes = new Map(range.blocks.map((block) => [block.number, block.hash]));
  for (const observation of range.observations) {
    const expected = hashes.get(observation.blockNumber);
    if (!expected || !observation.blockHash || !sameHash(observation.blockHash, expected)) {
      throw new Error(`Log does not belong to the canonical range at block ${observation.blockNumber}`);
    }
  }
}

/** The range tail is reread after log/header collection to catch a racing reorg. */
export function assertCanonicalRangeTail(range: CanonicalRangeForValidation, reread: CanonicalRangeBlock): void {
  const tail = range.blocks[range.blocks.length - 1];
  if (!tail || reread.number !== tail.number || !sameHash(reread.hash, tail.hash)) {
    throw new Error("Canonical range tail changed during collection");
  }
}
