# Mainnet Portfolio API

`GET /api/v1/portfolio/:address` returns the first Portfolio view for one chain-1404 wallet. Pass a 20-byte 0x address, using a valid checksum for mixed case. The route accepts no query parameters. Responses use `Cache-Control: private, no-store`.

The existing success envelope carries the following fields in `data`.

| Field | Meaning |
| --- | --- |
| `address`, `chainId` | Lowercase account and numeric chain ID 1404 |
| `blockNumber`, `blockHash`, `observedAt` | Verified head used for current values and the UTC time it was observed |
| `indexedThroughBlock` | Last confirmed block included in claims and activity |
| `balances` | Same fields as `/staker/totalStaked/:address`, including unbonding-only positions and estimated weekly earnings |
| `rewards` | Same fields as `/staker/rewards/:address`, including actual per-pool yield |
| `history` | First ten rows and next cursor from `/staker/recentHistory/:address`, or `null` if unavailable |

Use exact decimal arithmetic for BDAG amounts. A position can appear before its activity row. The server uses confirmed events plus at most 256 recent blocks to identify pools, then reads their contract balances at the reported head. It verifies the block hash again after the reads. A miner's own pool is checked even when there is no deposit event. Current rewards come from the contract. Weekly earnings are projections.

Only concurrent calls for the same wallet, head hash and indexed height can share a portfolio computation. Each request checks network identity, index coverage and the chain head. The server retains no completed current balances for reuse. Historical wallet balances can reuse the existing short-lived cache keyed by wallet and canonical block.

The first eight known pool balances can load while the server verifies the index boundary and checks recent events. The server validates those events before querying any newly discovered pools and preserves the most recent activity order. It discards the response if the boundary or final head hash changes.

For wallets with indexed pools, the server reads the reward tally and miner split at the same height during discovery. A first deposit that appears only in recent events triggers these reads on demand. An empty or fully exited position can still show withdrawals if projection inputs are unavailable. Active positions require complete inputs. Up to eight pools can calculate projections concurrently within the existing RPC transport limits.

## Handling errors

- HTTP 400 indicates an invalid wallet or query string. Other networks return HTTP 404 for a valid wallet.
- HTTP 503 indicates an unavailable or unverified portfolio. Retry with backoff. Never substitute zero balances.
- A successful response with `history: null` means the history query failed or took longer than 1.5 seconds. Fetch history separately. A verified empty list has `activities: []`.
- Use the existing history route for pagination and background refreshes. Do not poll the complete snapshot every five seconds. Keep live wallet, Legacy, clock and transaction checks separate.

## Rollout

Deploy the backend before enabling the new frontend. Keep the wallet API responsible for this path. Update the public pool worker to the same build. Compare the block identity, exact totals, per-pool rewards and first activity page against a known account. Check that the header and Portfolio share one initial fetch. Check switching accounts, an empty wallet and recovery from an unavailable RPC.

Existing individual endpoints remain available. If rollback is required, roll back the frontend before the API. No schema migration, new database worker or contract deployment is needed.
