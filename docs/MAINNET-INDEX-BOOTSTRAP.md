# Mainnet staking API bootstrap

This is a derived API index. It does not change contracts, balances, epochs or chain history.

## Verified activation scope

Use a fresh dedicated Mainnet database and the sealed, hash-pinned Mainnet profile. Do not reuse Testnet data or manually advance `last_indexed_block`.

```dotenv
NETWORK_ID=1404
RPC_URL=http://bdag-mainnet-staking-rpc:42749/archive
INDEXER_HISTORY_SCOPE=mainnet-activation
INDEXER_START_BLOCK=32116701
INDEXER_START_BLOCK_HASH=0xa970218ee521d8a57b8640faa82739da6349b47fb11f65f9c86a0067effa4f6e
INDEXER_CONFIRMATIONS=64
INDEXER_BATCH_SIZE=200
INDEXER_BLOCK_CONCURRENCY=8
LEGACY_BACKFILL_BATCH_SIZE=10000
```

Also configure the verified genesis, `GOVERNANCE_FIXTURE_MANIFEST_PATH` and its SHA-256, V2 `STAKING_CONTRACT_ADDRESS`, and the matching `STAKING_CONTRACTS_JSON`. The registry must retain Legacy `staking/v1` from block 0 without an end block. V2, both credentials, Governor, ChainTally and Hub begin at activation. Their addresses must match the sealed profile.

Before any fresh scoped start, the worker verifies the canonical historical checkpoint, exact activation block hash, activation marker transition, absence of V2 before activation, pinned runtime code, proxy implementations and at least 64 confirmations. Restarts also verify the persisted activation header against the live chain. A reorg crossing this boundary stops indexing for review instead of deleting its evidence.

Build with Node 24, initialize the database using the existing migrations, and run `npm run worker`. The worker reads every confirmed block from activation onward, including ongoing Legacy exits. Catch-up and polling use bounded batches (1–500 blocks) and header concurrency (1–16). `BDAG_RPC_READ_INTERVAL_MS` can pace calls further; increase resources only after measuring progress against live chain growth. Confirmations cannot be reduced below 64 on Mainnet.

## Separate Legacy event history

Run `npm run backfill:legacy` with the same sealed profile, database and archive gateway. This scans Legacy events from genesis through activation minus one in sequential ranges of at most 10,000 blocks. Header reads are bounded and every returned event must match a canonical block hash. The range tail and activation anchor are checked again before persistence.

Each range and its own `legacy_events_before_32116701` cursor commit atomically. A failed range can be retried. The importer never moves the live reward-index watermark or invents historical pool mining records. Running it alongside the live worker is safe because their block ranges do not overlap; use only one importer to avoid duplicate work. No keys or on-chain transactions are involved.

Native operator auto-stake can exist without a `Staked` event. Event backfill therefore does **not** certify complete historical pool discovery. Legacy UI must preserve direct contract reads of pending withdrawals, the wallet's own operator pool and manually entered pool addresses. An empty partial history must never be displayed as proof of no Legacy stake.

## Readiness contract

`GET /api/v1/indexing/status` returns the standard success envelope with `data` containing:

- `chainId`, `scope`, `fromBlock`, `indexedThroughBlock`, `confirmedHead`, `confirmations`, `lagBlocks`.
- `headBlock`, `headHash`, `observedAt` (ISO UTC).
- `status`: `ready` or `catching-up`.
- `legacy.eventHistoryComplete`, `legacy.eventsIndexedThroughBlock`, `legacy.poolDiscoveryComplete`.

Each response validates the network and indexed watermark against canonical RPC headers. `ready` requires index coverage from the declared start through a confirmed block within 256 blocks of the live head. It describes **current activation-scoped coverage**, not all pre-activation history. The API rejects indexed staking totals and pool listings with HTTP 503 while Mainnet indexing is incomplete. The frontend must also gate empty states on a fresh Mainnet-ready response and label partial Legacy discovery.

`GET /api/v1/staker/:wallet/legacy` retains all indexed `v1` activities, including exits after activation, and includes the same `historyCoverage`. Full-history/Testnet defaults remain unchanged.

## Single trusted reverse proxy

Set `TRUST_PROXY_HOPS=1` only for a private API reachable exclusively through the trusted Caddy proxy. Caddy must replace `X-Forwarded-For` with the verified client address after checking its origin gate. Express then uses the nearest forwarded address for rate limits and ignores earlier caller-supplied entries. Direct API access must remain unavailable. The default is no proxy trust; values other than 0, 1 or false are rejected. Existing Testnet deployments are unchanged unless explicitly opted in.

## Mainnet voting eligibility

Use the existing `GET /api/v1/eligibility/{currentVotingEpoch}` after the index reports ready. Each API process builds one snapshot on demand. A cold request returns HTTP 503 with `Retry-After: 15`. Retry after that interval on the same process. A restart or epoch change requires another build. A failed check returns 503 and never publishes partial voting power. Check API and index health before retrying repeated failures.

Only finalized earnings from the preceding epoch count. Delegation changes take effect next epoch, and pool registrations aid discovery. Explicit pool lists and exact agreement with both native chamber totals are required. The service excludes Legacy activity only after the credential confirms V2 as the source for that earning epoch. Exited stakes, reallocations and pool operators remain in the census.

Each read rechecks the sealed release, current epoch, chamber readiness and totals, canonical snapshot hash, index coverage and at least 64 confirmations. A build stops dispatching new reads on failure or after ten minutes. Each wallet query uses the bounded Mainnet read provider. No snapshot is persisted in the database.
