# Full repository structure

Unmarked entries belong to slice 1. **[later]** entries describe the full product,
not empty files to create now. An adopter owns real policy/feature documents.

```text
manifold/
  AGENTS.md                         scope/conduct
  README.md                         product/install/use/current evidence
  USAGE.md                          short configuration/command/reload guide
  .gitignore                        dependencies/private runtime material
  package.json                      Pi resources and pinned dependencies
  package-lock.json                 reproducible dependency graph
  tsconfig.json                     strict TypeScript/Node configuration
  .pi/
    skills/manifold-onboard/SKILL.md continuation guide (historical evidence)
    manifold/project.json           [adopter-owned] sole runtime config: inline profile or profile catalog
    manifold/profiles/NAME.json     [adopter-owned] editable clone profiles (catalog form)
    manifold/lock.json              [generated, tracked] pins for fetched use profiles
    manifold/cache/                 [ignored] content-addressed cache and rollback material
    manifold/journal.json           [ignored] transient catalog operation journal
    manifold/operator.lock          [ignored] transient command serialization lock
    manifold/state/manifold.sqlite  [ignored] canonical SQLite v2 (+ WAL/SHM)
    manifold/sessions/<agentId>/    [ignored] launcher-owned Pi session transcripts
    manifold/experiments/<run>/     [ignored] isolated communication test inputs/state
  specs/
    README.md                       index/decisions
    product.md                      roles/authority/feature meaning
    runtime.md                      complete runtime requirements
    communication.md                frozen first-slice contracts
    organization.md                 owner-approved 3a core plus frozen 3b/3c/3d contracts
    engineering.md                  Zod/types/size/performance
    structure.md                    this complete layout
    acceptance.md                   sole requirement/evidence ledger
    profile-composition.md          opt-in profile-composition contract and acceptance sidecar
  docs/
    architecture.md                 composition/source-of-truth boundaries
    layer2-organization.md          layer-2 design rationale (3a-3d implemented; live launch/timing pending)
    project/README.md               [later/adopter-owned] context
    project/features/<id>.md        [later/adopter-owned] requirements
  src/
    types/
      policy.ts                     Zod manifest/connection schemas and types
      protocol.ts                   Zod operations/messages/results, deadline fields and types
      storage.ts                    binding/storage boundary + operator release request/result types
      sessions.ts                   attention status and host callback types
      org.ts                        blueprint/deadline/launch/topology/team/task/assignment/claim/proposal/expectation Zod types
    policy.ts                       canonical paths/manifest/routes/blueprint path
    teams-blueprint.ts              owner blueprint load/validate/inheritance/digest
    teams.ts                        topology guards and lifecycle transitions
    coordination.ts                 planner/coordinator matching, readiness, deadlines, signals and proposals
    watchdog.ts                     injected-clock expectation pump and coalesced attention
    panes.ts                        pure 2x2 pane/tab layout planning (reuse/split/next-tab label)
    herdr.ts                        owner launch-profile validation, identity-bound command construction with per-agent sessions under .pi/manifold/sessions, default launcher, Herdr pane provider and terminator
    errors.ts                       safe error classification
    loader/
      index.ts                      strict project.json/pointer+lock schemas and public loader contract
      load.ts                       offline inline/catalog loading, journal and digest guards
      schema.ts                     compact-profile validation
      compose.ts                    explicit multi-profile selection/merge/conflict composition
      expand.ts                     compact profile -> Manifest + optional TeamsBlueprint
      cache.ts                      content-addressed profile cache, checksums and capacity
      paths.ts                      safe regular-file reads, private dirs, atomic writes
      lock.ts                       operator lock acquire/break/release
      source-git.ts                 bounded Git source fetch and pinning
      source-url.ts                 HTTPS source fetch with redirect/size bounds
      commands/                     /manifold profile catalog, journal, status and gc commands
    storage/
      schema.ts                     SQLite v1 base + additive v2 organization/expectation/launch/provisioning DDL
      database.ts                   open/close/transactions/statements, metadata diagnostics and operator policy rebind
      store.ts                      binding/messages/retries + org dispatch/digest guards + release audit
      launch.ts                     creation-intent/launch persistence, injected launcher/pane-provider execution, team-scoped names, provisioning record, reconcile
      terminate.ts                  recorded provisioned panes, injectable session termination after the safe release boundary
      expectations.ts               durable phase expectations, fulfillment/escalation and watchdog reads
      org/
        index.ts                    exports-only public surface: OrgStorage, prepareOrgSchema, ensureOrgSchema
        dispatch.ts                 OrgStorage operation switch and dispatch surface
        core.ts                     shared state, permissions, records, claims, mutations and service wiring
        reads.ts                    status, blueprint, team, task and ready-task pages
        teams.ts                    team create/scale/drain/retire and proposals
        tasks.ts                    task.create, task.deps and feature.plan
        assignments.ts              assign/dispatch/report/finalize/complete/fail
        schema.ts                   v1->v2 migration and blueprint metadata preparation
        assignment-reads.ts         assignment parsing, accountable-identity paging and phase evidence
    transport.ts                    actual Core NATS client/background pump
    extension.ts                    native tool/activation self-heal/operator release/owned cleanup
    inspector.ts                    read-only native footer/peer/history/teams/tasks/ready/launch presentation
    sessions.ts                     coalesced idle/busy/paused attention
    herdr.ts                        [later] authorized launch/reconciliation
    features.ts                     [later] feature revision/owner authority
  skills/manifold/SKILL.md           shared tool use/security semantics
  skills/manifold-organizer/SKILL.md guided staffing/lifecycle conduct
  examples/<name>/project.json      non-secret schema-valid fixtures (inline or catalog)
  scripts/
    check.ts                        host-SDK type/size/layout checks
    bench.ts                        repeatable durable communication timings
    experiment.ts                   prepare/inspect/wait for actual communication fixture
  tests/
    communication.test.ts           messages/retries/limits/binding/recovery
    boundaries.test.ts              schemas/paths/errors/package lifecycle
    sessions.test.ts                idle/busy/operator-pause/failed wake-up regression
    inspector.test.ts               footer/routes/bounded history/read-only TUI
    transport.test.ts               opt-in real Core NATS publication/reconciliation
    teams-blueprint.test.ts         strict blueprint/inheritance/caps/digest
    team-lifecycle.test.ts          team create/scale/drain/retire and permissions
    topology.test.ts                sequential/mesh/hub/relay/mixed guards
    assignments.test.ts             phase machine/replay/one-incoming/auto-lead
    claims.test.ts                  atomic path/shared-resource conflicts and release
    coordination-3b.test.ts         planner graph/readiness, coordinator reuse, proposals, limits
    watchdog.test.ts                fake-clock fulfillment/escalation, deadlines, coalescing, no mutation
    creation-3c.test.ts             launch profiles, fake launches, intent/reconcile, uncertainty
    provision-3e.test.ts            2x2 pane cap/overflow labels, team-scoped names, recorded panes, fail-closed
    termination-3f.test.ts          owned-pane/tab closure, shared tab, idempotent records, safe-boundary refusal
    migration-v2.test.ts            additive v1->v2, live-attempt refusal, no reset
    activation-recovery.test.ts     mismatch diagnostics, activation self-heal, operator release
    helpers.ts                      test-owned temporary project fixtures
    concurrency.test.ts             separate storage-process contention
    profile-load.test.ts            inline/catalog loading, lock, cache and journal guards
    profile-composition.test.ts     composition selection, merge, conflict, budget and recovery guards
    profile-composition-commands.test.ts composition command guards before effects
    profile-commands.test.ts        profile catalog, clone, journal, gc and rebind commands
    profile-cache.test.ts           cache/path safety, checksums, atomic writes and modes
    profile-journal.test.ts         catalog transaction/recovery paths
    profile-guard.test.ts           Store/Org digests and stale-policy boundaries
    profile-binding.test.ts         command registration and live-binding refusal
    profile-source-git.test.ts      Git source fetch/pin/refusal behavior
    profile-source-url.test.ts      HTTPS source fetch/redirect/size behavior
    workers/storage.ts              storage-only process probe
```

Pi -> store/policy; transport -> store/NATS; store -> database/schema/policy/types.
Storage imports neither Pi/Herdr nor a model. One distributable Pi package owns
extension plus shared skill; no install-time services or copied experiment state.
