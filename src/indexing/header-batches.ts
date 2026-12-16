import type { JsonRpcPayload, JsonRpcResult } from "ethers";
import { RpcReadProvider } from "../services/rpc-read-provider";

export function headerBatchOptions(
  chainId: number,
  scope: string,
  concurrency: number,
  size = 1,
  parallelism = 3,
) {
  if (chainId !== 1404 || scope !== "mainnet-activation" || size === 1) return null;
  if (!Number.isSafeInteger(size) || size < 1 || size > 16 ||
      !Number.isSafeInteger(parallelism) || parallelism < 1 || parallelism > 3 ||
      !Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 16) {
    throw new Error("Invalid Mainnet header batch limits");
  }
  return { size, parallelism: Math.min(concurrency, parallelism) };
}

/** Dedicated to numbered headers. Logs, the tail reread and activation checks use a separate provider. */
export class HeaderBatchProvider extends RpcReadProvider {
  private readonly waiting: Array<() => void> = [];
  private available: number;
  readonly readWindow: number;

  constructor(url: string, options: NonNullable<ReturnType<typeof headerBatchOptions>>) {
    super(url, 1404, { staticNetwork: true, cacheTimeout: -1, batchMaxCount: options.size, batchStallTime: 25 });
    this.available = options.parallelism;
    this.readWindow = options.size * options.parallelism;
  }

  // ethers may split a group when the shared RPC pacer delays a call. Enforce
  // the HTTP limit here too, so partial batches cannot increase fan-out.
  override async _send(payload: JsonRpcPayload | JsonRpcPayload[]): Promise<JsonRpcResult[]> {
    const calls = Array.isArray(payload) ? payload : [payload];
    const expected = new Set<number>();
    for (const call of calls) {
      if (call.method !== "eth_getBlockByNumber" || !Array.isArray(call.params) ||
          !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(call.params[0]) || call.params[1] !== false ||
          !Number.isSafeInteger(call.id) || expected.has(call.id)) {
        throw new Error("Invalid numbered header request");
      }
      expected.add(call.id);
    }
    if (this.available > 0) this.available--;
    else await new Promise<void>(resolve => this.waiting.push(resolve));
    try {
      const responses = await super._send(payload);
      // ethers pairs unordered responses by id. Reject extra and duplicate ids
      // before letting it decode any header or apply its ordinary RPC retries.
      if (responses.length !== calls.length || responses.some(row => !row || !expected.delete(row.id))) {
        throw new Error("Invalid header response IDs");
      }
      return responses;
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.available++;
    }
  }
}

export function checkedHeader<T extends { number: number; hash: string | null; parentHash: string }>(
  number: number, block: T | null,
): T & { hash: string } {
  if (!block || block.number !== number || !block.hash || !block.parentHash) {
    throw new Error(`Missing or mismatched canonical block ${number}`);
  }
  return block as T & { hash: string };
}

/** The last range may be short. Always advance from its actual committed tail. */
export async function catchUpConfirmedRanges(
  start: number,
  head: number,
  step: number,
  commit: (from: number, to: number, confirmed: number) => Promise<void>,
  refresh: () => Promise<number>,
): Promise<void> {
  if (!Number.isSafeInteger(step) || step < 1) throw new Error("Invalid range size");
  for (let from = start; from <= head;) {
    const to = Math.min(from + step - 1, head);
    await commit(from, to, head);
    from = to + 1;
    if (to === head) head = await refresh();
  }
}
