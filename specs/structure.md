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
    manifold/manifest.json          [adopter-owned] project identity/routing/agents
    manifold/blueprint.json         [adopter-owned] templates/topologies/caps/org permissions
    manifold/state/manifold.sqlite  [ignored] canonical SQLite v2 (+ WAL/SHM)
    manifold/experiments/<run>/     [ignored] isolated communication test inputs/state
  specs/
    README.md                       index/decisions
    product.md                      roles/authority/feature meaning
    runtime.md                      complete runtime requirements
    communication.md                frozen first-slice contracts
    organization.md                 owner-approved 3a core plus frozen 3b/3c contracts
    engineering.md                  Zod/types/size/performance
    structure.md                    this complete layout
    acceptance.md                   sole requirement/evidence ledger
  docs/
    architecture.md                 composition/source-of-truth boundaries
    layer2-organization.md          layer-2 design rationale (3a-3c implemented; live launch pending)
    project/README.md               [later/adopter-owned] context
    project/features/<id>.md        [later/adopter-owned] requirements
  src/
    types/
      policy.ts                     Zod manifest/connection schemas and types
      protocol.ts                   Zod operations/messages/results and types
      storage.ts                    binding/storage boundary + operator release request/result types
      sessions.ts                   attention status and host callback types
      org.ts                        blueprint/launch/topology/team/task/assignment/claim/proposal Zod types
    policy.ts                       canonical paths/manifest/routes/blueprint path
    blueprint.ts                    owner blueprint load/validate/inheritance/digest
    teams.ts                        topology guards and lifecycle transitions
    coordination.ts                 planner/coordinator matching, readiness, signals and proposals
    herdr.ts                        owner launch-profile validation, command construction, default launcher
    errors.ts                       safe error classification
    storage/
      schema.ts                     SQLite v1 base + additive v2 organization DDL
      database.ts                   open/close/transactions/statements, metadata mismatch diagnostics
      store.ts                      binding/messages/retries + org dispatch/digest guards + release audit
      org.ts                        v2 migration, team/task/assignment/claim transitions, plan/dispatch/proposals
      launch.ts                     creation-intent/launch persistence, injected launcher execution, reconcile
    transport.ts                    actual Core NATS client/background pump
    extension.ts                    native tool/activation self-heal/operator release/owned cleanup
    inspector.ts                    read-only native footer/peer/history/teams/tasks/ready/launch presentation
    sessions.ts                     coalesced idle/busy/paused attention
    herdr.ts                        [later] authorized launch/reconciliation
    features.ts                     [later] feature revision/owner authority
  skills/manifold/SKILL.md           shared tool use/security semantics
  skills/manifold-organizer/SKILL.md guided staffing/lifecycle conduct
  examples/communication.manifest.json non-secret illustrative policy
  examples/communication.blueprint.json non-secret illustrative organization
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
    org-blueprint.test.ts           strict blueprint/inheritance/caps/digest
    team-lifecycle.test.ts          team create/scale/drain/retire and permissions
    topology.test.ts                sequential/mesh/hub/relay/mixed guards
    assignments.test.ts             phase machine/replay/one-incoming/auto-lead
    claims.test.ts                  atomic path/shared-resource conflicts and release
    coordination-3b.test.ts         planner graph/readiness, coordinator reuse, proposals, limits
    creation-3c.test.ts             launch profiles, fake launches, intent/reconcile, uncertainty
    migration-v2.test.ts            additive v1->v2, live-attempt refusal, no reset
    activation-recovery.test.ts     mismatch diagnostics, activation self-heal, operator release
    helpers.ts                      test-owned temporary project fixtures
    concurrency.test.ts             separate storage-process contention
    workers/storage.ts              storage-only process probe
```

Pi -> store/policy; transport -> store/NATS; store -> database/schema/policy/types.
Storage imports neither Pi/Herdr nor a model. One distributable Pi package owns
extension plus shared skill; no install-time services or copied experiment state.
