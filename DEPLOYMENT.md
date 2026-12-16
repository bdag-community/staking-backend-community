# Branches and deployment

Contributions go to `develop`. Maintainers promote reviewed changes to `main`.
GitHub Actions runs unprivileged tests and builds. Runtime credentials stay
with the operators of the deployment target.

This repository does not run the former provider's Kubernetes workflows.
A future deploy job must use the approved component-specific target and
a branch-restricted environment.

## Mainnet indexer operations

The Mainnet service creates missing tables at startup. Apply reviewed migrations
explicitly for changes to existing tables. Repeated startup schema alterations
can duplicate the unique constraint on the pool registration nonce.

For the Mainnet activation index, set `INDEXER_HEADER_BATCH_SIZE` to 2–16 to
group numbered block reads through the private archive gateway. The default
is 1. `INDEXER_HEADER_BATCH_CONCURRENCY` limits the number of in-flight HTTP
batches to 1–3, capped by `INDEXER_BLOCK_CONCURRENCY`. Keep log queries and
the final canonical header checks separate. Monitor RPC availability, index
lag and the separate Legacy history cursor. Set the batch size back to 1
to return to single requests. Keep at least 64 confirmations.
