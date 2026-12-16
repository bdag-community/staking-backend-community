import { ethers } from 'ethers';
import { createRpcPacer } from './rpc-pacing';
const pace = createRpcPacer(Number(process.env.BDAG_RPC_READ_INTERVAL_MS ?? '0'));
const READS = new Set(['eth_chainId','eth_blockNumber','eth_getBlockByNumber','eth_getBlockByHash','eth_getLogs','eth_call','eth_getCode','eth_getStorageAt','eth_getBalance','eth_getTransactionCount','eth_getTransactionByHash','eth_getTransactionReceipt']);
function unavailable(error: unknown): boolean {
  const e = error as {message?: string; error?: {message?:string}; info?:{error?:{message?:string}}};
  return [e?.message,e?.error?.message,e?.info?.error?.message].some(message=>['EVM head unavailable','EVM head unavailable on forwarded request','EVM head unavailable at dispatch'].includes(message ?? ''));
}
/** A changing native head can reject a valid read; never resubmit a write here. */
export async function retryDispatchRead<T>(method: string, operation: () => Promise<T>, sleep: (ms:number)=>Promise<void> = ms=>new Promise(resolve=>setTimeout(resolve,ms))): Promise<T> {
  for (let attempt=0; ; attempt++) {
    try { return await operation(); }
    catch(error) {
      if (!READS.has(method) || !unavailable(error) || attempt>=7) throw error;
      await sleep(Math.min(100*2**attempt,1000));
    }
  }
}
// These methods return immutable hex strings. Coalesce only unfinished reads
// at an explicit block number; latest/pending and every write keep their own
// dispatch. Complete results/errors are never cached across epochs or reorgs.
const FIXED_STRING_READS = new Map([
  ['eth_call', 1], ['eth_getCode', 1], ['eth_getStorageAt', 2],
  ['eth_getBalance', 1], ['eth_getTransactionCount', 1],
]);
function fixedReadKey(method: string, params: Array<any> | Record<string, any>): string | undefined {
  const index = FIXED_STRING_READS.get(method);
  if (index === undefined || !Array.isArray(params)) return undefined;
  const tag = params[index];
  if (typeof tag !== 'string' || !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(tag)) return undefined;
  return JSON.stringify([method, params]);
}
export class RpcReadProvider extends ethers.JsonRpcProvider {
  private readonly pinnedReads = new Map<string, Promise<any>>();
  override async send(method: string, params: Array<any> | Record<string, any>): Promise<any> {
    const key = fixedReadKey(method, params);
    const existing = key === undefined ? undefined : this.pinnedReads.get(key);
    if (existing) return existing;
    const request = retryDispatchRead(method,async()=>{await pace(); return super.send(method,params);});
    // Bound bookkeeping without rejecting requests or changing the pacer.
    if (key === undefined || this.pinnedReads.size >= 128) return request;
    const tracked = request.finally(() => { this.pinnedReads.delete(key); });
    this.pinnedReads.set(key, tracked);
    return tracked;
  }
}

// Only the Mainnet API uses this transport. Keep the indexer, historical
// backfills and wallet broadcasts on their existing, separate providers.
export class MainnetApiReadProvider extends RpcReadProvider {
  private active = 0;
  private readonly waiting = new Set<() => boolean>();

  constructor(url: string) {
    const connection = new ethers.FetchRequest(url);
    // The service owns retries. Do not let an SDK retry loop outlive the
    // 12-second contract deadline and race the next attempt indefinitely.
    connection.timeout = 10_000;
    connection.setThrottleParams({ maxAttempts: 1 });
    super(connection, 1404, { staticNetwork: true, batchMaxCount: 8, batchStallTime: 12 });
  }

  // The app's custom fetch transport listens for cancellation but does not
  // enforce FetchRequest.timeout on its own. Cancel only this HTTP request.
  override _getConnection() {
    const request = super._getConnection();
    const send = request.getUrlFunc;
    request.getUrlFunc = async (req, signal) => {
      const timer = setTimeout(() => request.cancel(), req.timeout);
      try { return await send(req, signal); }
      finally { clearTimeout(timer); }
    };
    return request;
  }

  private async acquireSlot() {
    if (this.destroyed) throw new Error('Mainnet API provider destroyed');
    // Leave half of the gateway's 20 concurrent requests for other consumers.
    if (this.active < 10) { this.active++; return; }
    if (this.waiting.size >= 20) throw new Error('Mainnet API reads are busy');

    // Keep queue time plus the HTTP deadline below the service's 12s limit.
    const waitMs = 1_250;
    const deadline = performance.now() + waitMs;
    await new Promise<void>((resolve, reject) => {
      const wake = () => {
        this.waiting.delete(wake);
        clearTimeout(timer);
        if (this.destroyed || performance.now() >= deadline) {
          reject(new Error('Mainnet API reads are busy'));
          return false;
        }
        resolve();
        return true;
      };
      const timer = setTimeout(() => {
        this.waiting.delete(wake);
        reject(new Error('Mainnet API reads are busy'));
      }, waitMs);
      this.waiting.add(wake);
    });
  }

  private releaseSlot() {
    // Set iteration is FIFO. Hand the existing slot to the first live waiter.
    for (const wake of this.waiting) if (wake()) return;
    this.active--;
  }

  override destroy() {
    super.destroy();
    for (const wake of this.waiting) wake();
  }

  override async send(method: string, params: Array<any> | Record<string, any>) {
    if (!READS.has(method)) throw new Error('Mainnet API transport permits only reads');
    return super.send(method, params);
  }

  override async _send(payload: ethers.JsonRpcPayload | ethers.JsonRpcPayload[]) {
    const rows = Array.isArray(payload) ? payload : [payload];
    const ids = new Set(rows.map(row => row.id));
    if (rows.length > 8 || ids.size !== rows.length || rows.some(row => !READS.has(row.method))) {
      throw new Error('Invalid Mainnet API read batch');
    }
    await this.acquireSlot();
    try {
      if (this.destroyed) throw new Error('Mainnet API provider destroyed');
      const result = await super._send(payload);
      if (result.length !== rows.length || result.some(row => !row || !ids.delete(row.id))) {
        throw new Error('Invalid Mainnet API response IDs');
      }
      return result;
    } finally {
      this.releaseSlot();
    }
  }
}
