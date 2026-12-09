export interface CanonicalRecord { blockNumber: number; blockHash: string; }
export type HistoryScope = 'full-history' | 'mainnet-activation';
export function reorgRewindTarget(ancestor: number, boundary: number, scope: HistoryScope): number {
  if (scope === 'mainnet-activation' && ancestor < boundary) throw new Error('Canonical recovery would cross the verified activation boundary; preserve data for review');
  return ancestor;
}
export async function verifyCoverageBoundary(indexed:{number:number;hash:string}|null,read:(number:number)=>Promise<{hash:string|null}|null>) {
  if(indexed&&(await read(indexed.number))?.hash?.toLowerCase()!==indexed.hash.toLowerCase())throw Error('Index watermark does not match canonical history');
}
export function indexingOptions(input:{chainId:number;scope:string;fromBlock:number;confirmations:number;batchSize:number;concurrency:number}) {
  if(!['full-history','mainnet-activation'].includes(input.scope))throw Error('Invalid indexing history scope');
  if(!Number.isSafeInteger(input.confirmations)||input.confirmations<0)throw Error('Invalid confirmation boundary');
  if(input.chainId===1404&&input.confirmations<64)throw Error('Mainnet indexing requires at least 64 confirmations');
  if(input.scope==='mainnet-activation'&&(input.chainId!==1404||!Number.isSafeInteger(input.fromBlock)||input.fromBlock<1))throw Error('Activation scope requires a Mainnet activation boundary');
  if(!Number.isSafeInteger(input.batchSize)||input.batchSize<1||input.batchSize>500||!Number.isSafeInteger(input.concurrency)||input.concurrency<1||input.concurrency>16)throw Error('Indexer batch/concurrency exceeds safe bounds');
  return {scope:input.scope as HistoryScope,batchSize:input.batchSize,concurrency:input.concurrency};
}

export function indexCoverage(input:{scope:HistoryScope;fromBlock:number;head:number;confirmations:number;indexedThroughBlock:number|null;legacyIndexedThroughBlock:number|null}) {
  const confirmed=confirmedHead(input.head,input.confirmations),indexed=input.indexedThroughBlock;
  if(indexed!==null&&(!Number.isSafeInteger(indexed)||indexed<0||indexed>confirmed))throw Error('Index is ahead of the confirmed chain');
  const ready=indexed!==null&&indexed>=input.fromBlock&&input.head-indexed<=256;
  const complete=ready&&input.scope==='full-history'&&input.fromBlock===0;
  return {scope:input.scope,fromBlock:input.fromBlock,indexedThroughBlock:indexed,confirmedHead:confirmed,
    confirmations:input.confirmations,lagBlocks:indexed===null?null:confirmed-indexed,status:ready?'ready' as const:'catching-up' as const,
    legacy:{eventHistoryComplete:complete||(ready&&input.scope==='mainnet-activation'&&input.legacyIndexedThroughBlock!==null&&input.legacyIndexedThroughBlock>=input.fromBlock-1),
      eventsIndexedThroughBlock:complete?indexed:input.legacyIndexedThroughBlock,poolDiscoveryComplete:complete}};
}

/** Head is eligible only once it has the requested number of descendants. */
export function confirmedHead(head: number, confirmations: number): number {
  if (!Number.isSafeInteger(head) || !Number.isSafeInteger(confirmations) || head < 0 || confirmations < 0) throw new Error("Invalid confirmation boundary");
  return Math.max(0, head - confirmations);
}

/** Returns null when history is canonical, otherwise the last common ancestor (-1 means none retained). */
export async function findReorgAncestor(
  newestFirst: readonly CanonicalRecord[],
  readHash: (blockNumber: number) => Promise<string | null>,
): Promise<number | null> {
  let mismatch = false;
  for (const record of newestFirst) {
    const observed = await readHash(record.blockNumber);
    if (observed?.toLowerCase() === record.blockHash.toLowerCase()) return mismatch ? record.blockNumber : null;
    mismatch = true;
  }
  return mismatch ? -1 : null;
}

/** A version is part of the event identity to make proxy history auditable. */
export function versionedEventKey(txHash: string, logIndex: number, contractVersion: string): string {
  if (!/^0x[0-9a-fA-F]{64}$/.test(txHash) || !Number.isInteger(logIndex) || logIndex < 0 || !contractVersion) throw new Error("Invalid versioned event identity");
  return `${txHash.toLowerCase()}:${logIndex}:${contractVersion}`;
}
