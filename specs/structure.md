# Full repository structure

Unmarked entries belong to slice 1. **[later]** entries describe the full product,
not empty files to create now. An adopter owns real policy/feature documents.

```text
manifold/
  AGENTS.md                         scope/conduct
  README.md                         product/install/use/current evidence
  .gitignore                        dependencies/private runtime material
  package.json                      Pi resources and pinned dependencies
  package-lock.json                 reproducible dependency graph
  tsconfig.json                     strict TypeScript/Node configuration
  .pi/
    skills/manifold-onboard/SKILL.md continuation guide (historical evidence)
    manifold/manifest.json          [adopter-owned] project policy
    manifold/state/manifold.sqlite  [ignored] canonical SQLite (+ WAL/SHM)
    manifold/experiments/<run>/     [ignored] isolated communication test inputs/state
  specs/
    README.md                       index/decisions
    product.md                      roles/authority/feature meaning
    runtime.md                      complete runtime requirements
    communication.md                frozen first-slice contracts
    engineering.md                  Zod/types/size/performance
    structure.md                    this complete layout
    acceptance.md                   sole requirement/evidence ledger
  docs/
    architecture.md                 composition/source-of-truth boundaries
    project/README.md               [later/adopter-owned] context
    project/features/<id>.md        [later/adopter-owned] requirements
  src/
    types/
      policy.ts                     Zod manifest/connection schemas and types
      protocol.ts                   Zod operations/messages/results and types
      storage.ts                    internal binding/storage boundary types
      sessions.ts                   attention status and host callback types
    policy.ts                       canonical paths/manifest/routes
    errors.ts                       safe error classification
    storage/
      schema.ts                     SQLite schema/indexes
      database.ts                   open/close/transactions/statements
      store.ts                      binding/messages/retries/reconciliation
    transport.ts                    actual Core NATS client/background pump
    extension.ts                    native tool/activation/owned cleanup
    inspector.ts                    read-only native footer/peer/history presentation
    sessions.ts                     coalesced idle/busy/paused attention
    herdr.ts                        [later] authorized launch/reconciliation
    coordination.ts                 [later] assignments/claims/completion
    features.ts                     [later] feature revision/owner authority
  skills/manifold/SKILL.md           shared tool use/security semantics
  examples/communication.manifest.json non-secret illustrative policy
  scripts/
    check.ts                        host-SDK type/size/layout checks
    bench.ts                        repeatable durable communication timings
    experiment.ts                   prepare/inspect/wait for actual communication fixture
  tests/
    communication.test.ts           messages/retries/limits/binding/recovery
    boundaries.test.ts              schemas/paths/errors/package lifecycle
    sessions.test.ts                idle/busy/cancelled/failed wake-up regression
    inspector.test.ts               footer/routes/bounded history/read-only TUI
    transport.test.ts               opt-in real Core NATS publication/reconciliation
    helpers.ts                      test-owned temporary project fixtures
    concurrency.test.ts             separate storage-process contention
    workers/storage.ts              storage-only process probe
```

Pi -> store/policy; transport -> store/NATS; store -> database/schema/policy/types.
Storage imports neither Pi/Herdr nor a model. One distributable Pi package owns
extension plus shared skill; no install-time services or copied experiment state.
