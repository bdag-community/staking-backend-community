import { ethers } from 'ethers';
import { ContractRegistry, eventAbiFor } from '../contracts/contract-registry';
import { AppError } from '../helpers/appError.helper';
import { MainnetProfile, verifyMainnetReadContext } from '../lib/mainnet-profile';
import { buildEligibilitySnapshot, EligibilityInput, EligibilityRpc } from './governance-eligibility';

type Snapshot = Awaited<ReturnType<typeof buildEligibilitySnapshot>>;
type Read = (method: string, params: unknown[]) => Promise<unknown>;
type Census = EligibilityInput['indexed'] & { blockNumber: number; blockHash: string };
export type StakingScope = { version: string; activationBlock: number };
type Source = {
  profile: MainnetProfile;
  digest: string;
  manifest: EligibilityInput['manifest'];
  registry: ContractRegistry;
  confirmations: number;
  census: (epoch: number, confirmed: number, scope: StakingScope) => Promise<Census>;
  indexedHash: (number: number, confirmedHead: number) => Promise<string | null>;
  read: Read;
};
const unavailable = (message: string) => new AppError(message, 503);
const migrationBundle = 'd64f893f7d1eae52b369d59d434f7c5f6745794fb0610a7d71456022d38aa33f';
const activation = 32_116_701;
const activationHash = '0xa970218ee521d8a57b8640faa82739da6349b47fb11f65f9c86a0067effa4f6e';
const activationRoot = '0xb39ff199786ca9e3577ac38148e9c8532567f3a62f2cc3b34badfc646484cd26';
const commitment = '0x2a2c5a9b95edb92ef988d78d04fc0e7242fe94658296672877f84ad0a845d973';
const credentials = new ethers.Interface([
  ...new ethers.Interface(eventAbiFor('miningCredential')).fragments,
  'function stakingSourceAt(uint256) view returns (address)',
]);

// Pin decoded calls directly to the selected block. A static-network provider's
// getNetwork() is not a live identity check, so use explicit eth_chainId below.
function rpcFor(read: Read): EligibilityRpc {
  const quantity = (value: unknown) => {
    if (typeof value !== 'string' || !/^0x[0-9a-f]+$/i.test(value) || !Number.isSafeInteger(Number(value))) {
      throw unavailable('Invalid eligibility chain quantity');
    }
    return Number(value);
  };
  return {
    network: async () => quantity(await read('eth_chainId', [])),
    head: async () => quantity(await read('eth_blockNumber', [])),
    block: async number => {
      const header = await read('eth_getBlockByNumber', [ethers.toQuantity(number), false]) as { number: string; hash: string } | null;
      if (!header || quantity(header.number) !== number || !ethers.isHexString(header.hash, 32)) throw unavailable('Invalid eligibility header');
      return { number, hash: header.hash.toLowerCase() };
    },
    credential: async (to, method, args, block) => {
      const data = credentials.encodeFunctionData(method, args);
      const raw = await read('eth_call', [{ to, data }, ethers.toQuantity(block)]);
      if (typeof raw !== 'string') throw unavailable('Invalid credential response');
      return credentials.decodeFunctionResult(method, raw)[0];
    },
  };
}

async function verifyRelease(source: Source, number: number) {
  const { profile, read } = source;
  const tag = ethers.toQuantity(number);
  const storage = (slot: string) => read('eth_getStorageAt', [profile.epochClock.reader, ethers.id(slot), tag]);
  const [anchor, marker, manifest] = await Promise.all([
    read('eth_getBlockByNumber', [ethers.toQuantity(activation), false]) as Promise<{ hash: string; stateRoot: string } | null>,
    storage('bdag.mainnet.dao.staking.v2.activation'), storage('bdag.mainnet.dao.staking.v2.manifest'),
  ]);
  if (profile.nativeMigrationBundleSha256 !== migrationBundle || number < activation || anchor?.hash !== activationHash || anchor.stateRoot !== activationRoot ||
      marker !== ethers.toBeHex(activation, 32) ||
      manifest !== commitment) throw unavailable('Mainnet eligibility release mismatch');
  await verifyMainnetReadContext(profile, (method, params) =>
    read(method, params.map(param => param === 'latest' ? tag : param)), ethers.keccak256);
}

// The only safe reason to exclude Legacy events is a verified V2-only source
// for this exact earning epoch. Keep exited positions and both sides of moves.
function stakingScope(source: Source, number: number): StakingScope {
  const active = source.registry.at(number);
  for (const kind of ['miningCredential', 'stakingCredential'] as const) {
    const entries = active.filter(c => c.kind === kind);
    if (entries.length !== 1 || entries[0].address !== source.profile.contracts[kind].toLowerCase()) {
      throw unavailable('Mainnet eligibility credentials changed');
    }
  }
  const v2 = active.filter(c => c.kind === 'staking' && c.address === source.profile.stakingProxy.toLowerCase());
  if (v2.length !== 1 || v2[0].fromBlock !== activation || v2[0].version === 'v1') {
    throw unavailable('Mainnet eligibility staking history changed');
  }
  return { version: v2[0].version, activationBlock: activation };
}

async function requireV2(source: Source, rpc: EligibilityRpc, epoch: number, block: number) {
  const address = await rpc.credential(source.profile.contracts.stakingCredential, 'stakingSourceAt', [epoch - 1], block);
  if (typeof address !== 'string' || address.toLowerCase() !== source.profile.stakingProxy.toLowerCase()) {
    throw unavailable('V2 eligibility is unavailable for that source epoch');
  }
}

async function requireEpoch(source: Source, rpc: EligibilityRpc, epoch: number, number: number) {
  const contracts = source.profile.contracts;
  const epochs = await Promise.all([contracts.miningCredential, contracts.stakingCredential]
    .map(address => rpc.credential(address, 'currentEpoch', [], number)));
  if (epochs.some(e => e !== BigInt(epoch))) throw unavailable('Eligibility requires the current voting epoch');
}

async function produce(source: Source, epoch: number) {
  const rpc = rpcFor(source.read);
  const confirmed = await rpc.head() - source.confirmations;
  const scope = stakingScope(source, confirmed);
  await verifyRelease(source, confirmed);
  await requireEpoch(source, rpc, epoch, confirmed);
  await requireV2(source, rpc, epoch, confirmed);
  const census = await source.census(epoch, confirmed, scope);
  if (census.blockNumber < activation || census.blockNumber > confirmed || confirmed - census.blockNumber > 200) {
    throw unavailable('Eligibility index is not current');
  }
  if (confirmed !== census.blockNumber) {
    await verifyRelease(source, census.blockNumber);
    await requireV2(source, rpc, epoch, census.blockNumber);
  }
  const { miningCredential: mining, stakingCredential: staking } = source.profile.contracts;
  return buildEligibilitySnapshot({
    rpc, epoch, chainId: 1404, genesisHash: source.profile.genesisHash, manifestHash: source.digest,
    manifest: source.manifest, indexed: census, blockNumber: census.blockNumber, indexedBlockHash: census.blockHash,
    credentialAddresses: { mining, staking },
  });
}

class ChangedSnapshot extends AppError {}
class ReplacedTip extends AppError {}

// Only a replacement of the sampled tip can be retried. Never reuse reads from
// that attempt. Keep both passes inside the round API's 10-second fetch budget.
async function qualify(source: Source, snapshot: Snapshot, now: () => number) {
  const budget = 9_000;
  const deadline = now() + budget;
  const expired = () => unavailable('Eligibility verification deadline reached');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(expired()), budget);
    timer.unref();
  });
  const checkTime = () => {
    if (now() >= deadline) throw expired();
  };
  const bounded = { ...source, read: async (method: string, params: unknown[]) => {
    checkTime();
    const value = await source.read(method, params);
    checkTime();
    return value;
  }};
  try {
    try {
      return await Promise.race([verifyOnce(bounded, snapshot), timeout]);
    } catch (error) {
      if (!(error instanceof ReplacedTip)) throw error;
      if (deadline - now() < 3_000) throw expired();
      return await Promise.race([verifyOnce(bounded, snapshot), timeout]);
    }
  } finally {
    clearTimeout(timer);
  }
}

// A voting epoch uses finalized earnings from the previous epoch. Recheck the
// current chain, epoch, deployment, indexed block and both totals on every hit.
async function verifyOnce(source: Source, snapshot: Snapshot) {
  const rpc = rpcFor(source.read);
  const { blockNumber, blockHash, epoch, manifestHash } = snapshot.provenance;
  const head = await rpc.head();
  if (manifestHash !== source.digest || head < blockNumber + source.confirmations) throw new ChangedSnapshot('Eligibility boundary changed', 503);
  const [indexed, header, tip] = await Promise.all([
    source.indexedHash(blockNumber, head - source.confirmations), rpc.block(blockNumber), rpc.block(head),
    requireEpoch(source, rpc, epoch, head),
  ]);
  if (indexed?.toLowerCase() !== blockHash || header?.hash !== blockHash) throw new ChangedSnapshot('Eligibility snapshot is no longer canonical', 503);
  await Promise.all([verifyRelease(source, head), requireV2(source, rpc, epoch, head)]);
  await Promise.all((['mining', 'staking'] as const).map(async chamber => {
    const address = source.profile.contracts[chamber === 'mining' ? 'miningCredential' : 'stakingCredential'];
    const [ready, total] = await Promise.all([
      rpc.credential(address, 'votingReady', [], head), rpc.credential(address, 'totalSupplyAt', [epoch], head),
    ]);
    if (ready !== true || total !== BigInt(snapshot.eligibleTotals[chamber])) throw new ChangedSnapshot('Eligibility supply changed', 503);
  }));
  const [last, current] = await Promise.all([rpc.head(), rpc.block(head)]);
  if (last < blockNumber + source.confirmations) throw unavailable('Eligibility confirmation depth changed');
  if (!current || !tip) throw unavailable('Invalid eligibility header');
  if (current.hash !== tip.hash) throw new ReplacedTip('Eligibility tip changed during verification', 503);
  await requireEpoch(source, rpc, epoch, last);
  return snapshot;
}

export class EligibilityPreparing extends AppError {
  constructor() { super('Verified Mainnet voting eligibility is being prepared. Retry shortly.', 503); }
}

// Exactly one current-epoch snapshot and one job per API process. A request
// disconnect never starts another build. The normal read path never waits for
// the full census or returns partial rows. No client-specified cache keys.
export class MainnetEligibility {
  private cached?: Snapshot;
  private job?: Promise<void>;
  private checking?: { epoch: number; digest: string; request: Promise<Snapshot> };
  private retryAfter = 0;

  constructor(private readonly reportFailure: (reason: string) => void, private readonly now = () => performance.now()) {}

  async get(epoch: number, source: Source): Promise<Snapshot> {
    if (!Number.isSafeInteger(epoch) || epoch <= 0 || !Number.isSafeInteger(source.confirmations) || source.confirmations < 64) {
      throw unavailable('Invalid Mainnet eligibility boundary');
    }
    if (this.job) throw new EligibilityPreparing();
    if (this.now() < this.retryAfter) throw unavailable('The verified Mainnet voting snapshot is unavailable. Retry shortly.');
    if (this.checking) {
      if (this.checking.epoch !== epoch || this.checking.digest !== source.digest) throw unavailable('Eligibility verification in progress');
      return this.checking.request;
    }
    const request = this.check(epoch, source).finally(() => { this.checking = undefined; });
    this.checking = { epoch, digest: source.digest, request };
    return request;
  }

  private async check(epoch: number, source: Source): Promise<Snapshot> {
    if (this.cached?.provenance.epoch === epoch && this.cached.provenance.manifestHash === source.digest) {
      try { return await qualify(source, this.cached, this.now); }
      catch (error) { if (error instanceof ChangedSnapshot) this.cached = undefined; throw error; }
    }
    const rpc = rpcFor(source.read);
    await requireEpoch(source, rpc, epoch, await rpc.head());
    this.cached = undefined;
    // A failed mapBounded worker rejects Promise.all while sibling reads may
    // still be in flight. Stop those workers before they can fetch more rows.
    // Never cancel the shared provider or unrelated API requests.
    const controller = new AbortController();
    const { signal } = controller;
    const deadline = setTimeout(() => controller.abort(), 10 * 60_000);
    deadline.unref();
    const bounded = { ...source, read: async (method: string, params: unknown[]) => {
      signal.throwIfAborted();
      const value = await source.read(method, params);
      signal.throwIfAborted();
      return value;
    }};
    this.job = produce(bounded, epoch)
      .then(snapshot => qualify(bounded, snapshot, this.now))
      .then(snapshot => { signal.throwIfAborted(); this.cached = snapshot; })
      .catch(error => {
        this.retryAfter = this.now() + 15_000;
        this.reportFailure(error instanceof AppError ? error.message : 'Mainnet eligibility verification failed');
      })
      .finally(() => {
        controller.abort();
        clearTimeout(deadline);
        this.job = undefined;
      });
    throw new EligibilityPreparing();
  }
}
