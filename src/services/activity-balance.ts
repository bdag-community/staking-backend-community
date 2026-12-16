import config from '../config/app.config';
import blockchain from './blockchain.service';
import { createReadSingleFlight } from './read-single-flight';

// Only the optional historical wallet balance in Recent Activity. Current
// balances, signing checks, rewards and transaction state never use this cache.
const balances = new Map<string, { value: bigint; expires: number }>();
const pending = createReadSingleFlight<bigint>(128, 'Activity reads are busy. Please retry shortly.');

export async function readActivityBalance(wallet: string, height: number, hash?: string | null) {
  if (Number(config.NETWORK_ID) !== 1404 || !hash) {
    // The legacy event backfill deliberately does not certify historical headers.
    return blockchain.getNativeBalance(wallet, height);
  }
  if (!/^0x[0-9a-f]{64}$/i.test(hash)) throw new Error('Invalid activity block hash');
  const key = [1404, wallet.toLowerCase(), height, hash.toLowerCase()].join(':');
  const cached = balances.get(key);
  if (cached && cached.expires > performance.now()) return cached.value;
  balances.delete(key);
  return pending(key, async () => {
    // EIP-1898 pins the result to the exact canonical block from the same
    // database snapshot as the activity. A replacement block gets a new key.
    const raw = await blockchain.getProvider().send('eth_getBalance', [
      wallet, { blockHash: hash, requireCanonical: true },
    ]);
    if (typeof raw !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/i.test(raw)) {
      throw new Error('Invalid historical wallet balance');
    }
    const value = BigInt(raw);
    if (balances.size >= 2048) balances.delete(balances.keys().next().value!);
    balances.set(key, { value, expires: performance.now() + 15_000 });
    return value;
  });
}
