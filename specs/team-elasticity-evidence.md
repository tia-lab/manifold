# Team elasticity — executed evidence

Companion to [team-elasticity.md](team-elasticity.md) (contract) and
[team-elasticity-plan.md](team-elasticity-plan.md) (mechanics). This file records
what was actually executed, per stage, with exact commands and limits. Absence of
an entry means the stage was not executed.

## Stage A — schema v3 (executed 2026-10-27)

Scope: additive v3 schema only. No behaviour change, no runtime team creation, no
creator trigger (deliberately deferred to Stage B so the writers exist first).

Changed surface:

- `src/storage/schema.ts`: `SCHEMA_VERSION = 3`; `teams.created_by TEXT NOT NULL
  DEFAULT ''` plus `teams_created_by` index; `created_by` added to the immutable
  team-content trigger; `provisioned_panes` release columns
  (`release_requested_at`, `release_actor`, `release_request`, `release_state`
  with CHECK, `release_lease_until`); `metadata.limits`; policy-rebind audit
  `from_limits`/`to_limits`.
- `src/storage/org/schema.ts`: v1 **and** v2 upgrade to v3 in one transaction;
  columns are added **before** `ORG_SCHEMA` runs, because its `teams_created_by`
  index targets the new column; creator backfill from
  `teams_history(event='created')`; the migration refuses with
  `STORAGE_UNAVAILABLE` naming any team without an attributable creator, leaving
  version and rows untouched; immutable team trigger rebuilt to protect
  `created_by`; `STALE_ATTEMPT` still guards zero live attempts.
- `src/storage/database.ts`: fresh-database metadata insert uses explicit columns;
  policy-rebind audit gains the limits columns.

Executed evidence:

- `npm run check` — passed (strict TypeScript + 700-line repository limit).
- `node --test tests/team-migration-v3.test.ts tests/migration-v2.test.ts` —
  **8/8 passed**: v1→v3, v2→v3, creator backfill, unattributable-team refusal with
  preserved rows/version, live-attempt refusal, fresh v3 database, creator
  immutability, unknown/future-database refusal.
- `npm test` — **325 passed, 1 opt-in NATS skip, 0 failed** (326 tests).
- Live database at `.pi/manifold/state/manifold.sqlite` remains **version 2**;
  no v3 code path opened it, so no live migration occurred.

Limits and non-effects: no behaviour change, no permission model, no creator
trigger, no compose/scale, no profile or project rewrite, no live activation, no
broker or Git effects beyond the Stage A commit.

## Stage B1 — project limits plumbing (executed 2026-10-27)

Scope: the attempt ceiling moves from the manifest/profile to a required,
project-level `limits` block. No permission, ownership, op or template change.

Changed surface:

- `src/types/limits.ts` (new): `LimitsSchema { maxActiveAttempts 1..256, reservedAttempts 0..1 }`.
- `src/types/policy.ts` / `src/types/profile.ts`: `maxActiveAttempts` removed from the
  manifest and the compact profile; inline projects require `limits`.
- `src/loader/index.ts`, `load.ts`, `schema.ts`: pointer and inline project carry
  `limits`; `LoadedConfiguration` exposes `limits` and `limitsDigest`.
- `src/storage/store.ts`: `limits`/`limitsHash`; `currentPolicy()` compares the
  limits digest; bind uses `attemptCeiling(agentId)`, which adds
  `reservedAttempts` only for the human-facing identity.
- `src/storage/database.ts`, `org/schema.ts`: metadata stores the limits digest;
  `checkMetadata` compares it; the v3 migration writes it.
- **Rebind now covers limits**: `RebindTarget` carries `limits`/`limitsDigest`,
  `rebindPolicyTo` validates and compares them, includes them in the request-id
  digest, updates `metadata.limits`, and records `from_limits`/`to_limits` in the
  retained audit. A limits-only change is a real rebind (`changed: true`).
- Project/profile/example fixtures migrated to the new shape.

Executed evidence:

- `npm run check` — passed.
- `npm test` — **325 passed, 1 opt-in NATS skip, 0 failed** (326).
- Live database: still **v2**, stored policy `ac1e004a…` versus the new configuration
  digest `0831bc7d…` — deliberately stale at the zero-work boundary; activation and
  migration remain Stage F.


## Stage B2 — capability model and team ownership (executed 2026-10-27)

Scope: one permission model (`compose`/`scale`/`retireOwn`), server-derived team
creators, ownership-scoped scale/retire. No op removal yet; `team.create`,
`team.propose` and `team.propose-change` remain but are gated by the new model.

Changed surface:

- `src/types/org.ts`: `ComposePermissionSchema { templates, topologies? }`,
  `ScalePermissionSchema { templates, scope: 'own'|'all' }`,
  `retireOwn: 'none'|'own'|'all'`; `mayCreateTeam`/`mayScaleTeam`/`mayRetireTeam`/
  `mayProposeTemplate` removed; `TeamSchema.createdBy` required.
- `src/storage/org/core.ts`: `permissionOf`, `requireCompose(actor, template)`,
  `requireScale(actor, team)`, `requireRetire(actor, team)`; scope `own` binds to
  `team.createdBy`.
- Creation paths (`team.create`, `team.propose`, dispatch proposal) write
  `created_by` from the server-derived actor; `OrgCore.team` exposes `createdBy`.
- `src/storage/schema.ts`: `require_team_creator` trigger rejects an empty creator.
- Rebind guard validates retire authority per team (`scope 'all'` or ownership)
  instead of a global boolean.
- `teams-blueprint.ts` resolves `compose.templates`/`scale.templates` references.
- `.pi/manifold/profiles/pm-managed.json`: lead full scope; PM `scale` on
  `pm-work` with scope `own` and `retireOwn: 'own'`; workers none; examples and
  legacy profiles migrated.

Executed evidence:

- `npm run check` — passed.
- `npm test` — **328 passed, 1 opt-in NATS skip, 0 failed** (329), including the
  new `tests/team-ownership.test.ts` (creator recorded, stranger scale/retire
  denied, empty creator refused by SQL).
- Live database untouched: still v2 and stale at the zero-work boundary.

Deliberate deviations from the contract draft (recorded, not hidden):

1. The "≤1 human-facing agent" rule is enforced in **composition** (`CONFLICT`),
   not in `validatePolicy`. A policy-wide rule broke the documented default-off
   behaviour (a single profile may legitimately declare several agents with the
   human-facing role); composition still cannot merge two distinct owners.
2. Per-owner quota is not implemented in this stage; it belongs with the compose
   preflight so the ceiling and quota are evaluated once.


## Stage B3 — removal sweep (executed 2026-10-27)

Scope: delete what the new model superseded. No behaviour change beyond the op
rename; the creation-op swap moves to Stage C because `team.compose` must exist
before `team.create` can be deleted.

Executed:

- Deleted tracked `.pi/manifold/config.json`, `.pi/manifold/teams.json`,
  `.pi/manifold/profiles/manifold.json`, `.pi/manifold/profiles/research.json`,
  `.pi/manifold/profiles/research/SKILL.md` and `tests/research-profile.test.ts`.
- `.pi/manifold/project.json` catalog now contains only `pm-managed`.
- Protocol op `org.blueprint` renamed to `org.teams.config` with no alias
  (protocol, dispatch, skill, tests, README, organization spec, layer-2 doc).
- Documentation no longer describes the deleted files as readable configuration.
- New `tests/repo-hygiene.test.ts` scans src, skills, tests, examples and the
  shipped profile directory for: deleted files, `org.blueprint`, legacy
  permission fields, and any profile-level `maxActiveAttempts`.

Executed evidence:

- `npm run check` — passed.
- `npm test` — **324 passed, 1 opt-in NATS skip, 0 failed** (325).
- Live database still v2 and stale at the zero-work boundary.


## Stage C1 — `team.compose` (executed 2026-10-27)

Scope: the new creation op exists beside the legacy ones; the op swap and the
removal of `team.create`/`propose`/`propose-change` land in C2.

Executed:

- `src/types/protocol.ts`: `TeamComposeSchema { template, name?, size?, topology?, reason, launch:true }`;
  `team.compose` added to the mutation union.
- `src/storage/org/compose.ts` (new): slot demand with per-role `maxCount` headroom;
  effective max = `min(bounds.maxMembers, caps.maxMembersPerTeam, slotMax)`;
  size validated against `minMembers..effectiveMax`; explicit topology override
  requires `compose.topologies`; hub/mesh require the actor to occupy the
  converger role; pool = declared agents only, excluding occupied teams, live
  attempts and agents reserved by open creation intents; per-owner quota against
  `caps.maxTeamsPerOwner`; the global team cap still applies.
- `src/types/org.ts`: `MemberSlotSchema.maxCount`, `CapsSchema.maxTeamsPerOwner` (default 4).
- Profile: `research-elastic` and `eng-elastic` templates (idle retire, hub/pm
  converger, slots pm 1, architect 1, researcher/engineer 2..3, reviewer 1),
  `researcher` role and launch profile, additional pool agents, PM scope
  `compose: {templates: [research-elastic, eng-elastic], topologies: ['hub']}`
  and `scale` on its own elastic teams, `retireOwn: 'own'`.

Executed evidence:

- `npm run check` — passed.
- `npm test` — **324 passed, 1 opt-in NATS skip, 0 failed** (325).
- Live database still v2 and stale at the zero-work boundary.

Not executed in C1 (C2): deleting `team.create`/`team.propose`/`team.propose-change`,
removing dispatch auto-proposal and proposal types, and the attempt-projection
preflight (launch rows in `launched` without a bound attempt).


## Stage D — scale-down member release (executed 2026-10-27)

Scope: `team.scale remove` no longer just sets `left_at`. It now releases the member's
provisioned pane/tab and ends the member's attempt, in two transactions around the
external close.

Implemented:

- `TerminationService.planMember(team, agent)` — guarded candidate set: refuses a pane
  also open for another team; keeps a tab open when another team still owns a pane in
  it; returns the attempt to end. No external calls.
- `TerminationService.recordMemberClosed(actor, request, team, agent, plan)` — closes
  the pane with a write-once CAS (`closed_at IS NULL`), ends the attempt, records
  `coordinator_releases`, clears the planned release intent.
- `src/storage/org/teams.ts`: `scaleTeam` split into `addMember` (one transaction) and
  `releaseMember` (decision transaction with a durable `release_state='planned'` intent
  and a 60 s lease → external close → record transaction). Replay is checked in the
  decision transaction; the record transaction revalidates the team id.
- `TerminationService.execute` accepts any `{ target }` plan, so member and team
  releases share one close path (including named-absence tolerance).

Executed evidence:

- `tests/team-scale-release.test.ts` (new, 3 cases): removal closes only the released
  member's pane, ends its attempt, writes one `coordinator_releases` row and a
  `scale_remove` history line; a pane shared with another team is refused before any
  close; a failing terminator fails closed with nothing recorded and a retry succeeds.
- `npm run check` — passed.
- `npm test` — **317 passed, 1 opt-in NATS skip, 0 failed** (318).

Deliberately deferred (recorded, not hidden): the lease is written but not yet enforced
for adoption of an orphaned planned intent, and the W6 residual (a crash between the
external close and the record transaction undercounts the attempt audit) is unchanged
from the team-retire path.


## Stage E — reconcile authority and stored-topology validation (executed 2026-10-27)

Implemented:

- `LaunchService.reconcile` now accepts the **intent creator** as well as the owner:
  a non-owner must have created the intent and must still hold compose/scale authority
  for that intent's purpose. A stranger is
  `DENIED: Only the intent creator or owner may reconcile this launch.`
- Rebind validates each active team's **stored topology** against the target template:
  `sequential`/`relay` always pass; `hub`/`mesh` require the stored `convergerRole` to
  exist as a template member slot. Otherwise the rebind is refused with
  `CONFLICT: ... stored topology the template cannot satisfy` before any metadata write.

Executed evidence:

- `tests/creation-3c.test.ts`: new case proves a non-owner composer reconciles its own
  uncertain launch while a stranger is refused with the creator/owner message.
- `tests/rebind-blueprint.test.ts`: new case composes a hub team and rebinds to a
  template whose slots no longer carry the stored converger role → `CONFLICT`, no audit
  row written.
- `npm run check` — passed.
- `npm test` — **320 passed, 1 opt-in NATS skip, 0 failed** (321).

Deliberately deferred: the plane identity check before closing a member (kept as the
provisioned-id trust boundary) and the journal-level `fromHumanFacingRole` capture.


## Stage F0–F3 — live migration and activation (executed 2026-10-27)

Executed at the release boundary (0 live attempts, 0 assignments, 0 claims,
0 waiting expectations, 0 pending launches, 0 pending mail, 0 active teams):

- **F0 backup:** `state/manifold.sqlite.pre-v3` written with `VACUUM INTO`
  (6,791,168 bytes) before any v3 code touched the database.
- **F1 migration:** the first `Store` open ran the v2 → v3 upgrade (created_by
  backfill from `teams_history`, limits/lease columns, trigger rebuild) and then
  refused the open with `STALE_POLICY` — expected, because the running
  configuration's policy digest differs from the stored one. Schema became v3.
- **F2 rebind:** `rebindPolicyTo` at the same boundary changed policy
  `ac1e004a…` → `63fa62e5…`, blueprint → `71d8c130…`, limits digest
  `71d5531a…`; `changed: true`, one audit row.
- **F3 verify:** `Store` opens cleanly; metadata version 3 with policy,
  blueprint and limits all equal to the running configuration; 0 active teams,
  0 live attempts, 0 teams with an empty creator.
- **Cleanup:** retired-agent session directories `sessions/research-1..8` removed;
  current identities kept (`arch-1`, `eng-1`, `eng-2`, `pm-1`, `pm-2`, `rev-1`).

Gate after migration: `npm run check` passed; `npm test` **324 passed, 1 opt-in
NATS skip, 0 failed** (325). A flaky shared-pane fixture was hardened by sharing
every pane row instead of one arbitrary row.

Not executed in this stage: starting the live `lead` session, composing the `pm`
and `pm-work` teams, and the first real elastic cycle (compose → work → dismantle
→ compose). Those are F4–F5 and need a bound lead session.



## Independent review log

Eleven read-only review rounds ran against this work. Their findings and the fixes made for
each are kept as a trail:

- [evidence/reviews-1.md](evidence/reviews-1.md) — rounds 1–6.
- [evidence/reviews-2.md](evidence/reviews-2.md) — rounds 7–11.

The contract ([team-elasticity.md](team-elasticity.md)) and the test suite are authoritative;
these logs record what was found, what changed and what was executed, including the
limitations of each probe.

## Ledger size

The 700-line gate caught this ledger after the eleventh round (706 lines). The review trail now
lives in [evidence/reviews-1.md](evidence/reviews-1.md) (rounds 1–6) and
[evidence/reviews-2.md](evidence/reviews-2.md) (rounds 7–11); this file holds the executed
stage evidence and the index. No history was deleted.

## Usability fixes — approved plan, items 1–2 (2026-10-27)

Owner-approved plan (`/tmp/plan-usability-3.md`, reviewer verdict 3 **APPROVE**) for the
still-relevant `.dev/ISSUES.md` items. Implemented so far:

- **Item 1 (I10) — mandatory broker.** Activation resolves the connection profile and
  connects with a 2000 ms bound **before any binding is written**; a missing reference names
  the environment variable, an unreachable broker is `TRANSPORT_DEGRADED` (driver errors are
  wrapped, endpoints never echoed), and the inbox subscription is established during
  activation — a subscribe failure closes the connection and refuses activation. `run()`
  reuses the same `ensureConnection()` so no second connection is opened. Tests:
  `tests/transport.test.ts` (missing env, unreachable at 50 ms, subscribe failure clears the
  connection, wake after `connectOnce`), `tests/activation-recovery.test.ts` (a refused
  preflight writes **zero** attempts). Contract §14.
- **Item 2 (I12) — assignment liveness.** `assigneeState`/`reachable` (seats.ts) with
  `live|pending|unreconciled|dead`; in-flight launches are pending, a never-bound launch older
  than two minutes is unreconciled (the ~19 h "launched idle" case), an ended attempt is dead
  and an unended one is live by design. `assign`/`dispatch` refuse dead and unreconciled
  assignees with actionable messages; the default assignee and `freeAssignee` only pick
  reachable members, and dispatch moves on to the next candidate team. Tests:
  `tests/assignee-liveness.test.ts` (five cases incl. the 19 h row and dispatch skipping).
  Contract §15.
- **Fixture migration** for the gate: 11 suites now seed a reachable assignee (pending launch
  or live binding) through `tests/helpers.ts` (`pendingMembers`, `liveMembers`,
  `endAttempt`), so the tests exercise a running crew instead of asserting the old
  no-liveness behaviour.

Executed: `npm run check` passed; `npm test` 376 tests, 375 pass, 1 opt-in NATS skip, 0 failed.


### Item 3 (P-A/I2) — `whoami`, committed

New read op `whoami`: identity/role, effective permissions from the active blueprint, the
agent's active member teams (role + converger flag), its non-terminal assignments (limit 20)
with `nextAction`, and capacity — global teams, per-owner quota `null` for the human-facing
role (bounded by the global cap), seats vs `maxActiveAttempts` plus the reserve, and the
agents with unreconciled launches. Store-level binding is added only by the ticket's owning
layer (the extension), and `status` already exposed it. Tests: `tests/whoami.test.ts` (five
cases: permissions, human-facing quota/reserve, mine filters, purity, unreconciled capacity)
and an extension-shape test asserting `whoami` carries the binding while `org.status` does
not. Contract §16; skill op list updated.


### Item 6 (I7/I6) — `team.archive`, committed

New terminal mutation `retired → archived` with retire authority, `archived_at`, one history
row, idempotent repeat and requestId replay; only retired teams qualify. Archived teams release
their name: the compose check excludes archived holders and names the holder id/state for every
other state, with the archive remedy only when the holder is retired. Tests:
`tests/team-archive.test.ts` (name reuse, refusals, idempotency, replay, `org.teams`), plus
`provision-3e` updated to the new message. Contract §17; skill op list updated.


### Item 4 (I3/I4) — actionable refusals, committed

Compose/assign/dispatch/scale/drain/retire denials now name the role, the target, the governing
permission field and its current value (plus the creator when scope decides). Stale policy and
limits digests point at `/manifold-rebind`. An already-created team's `team.launch` refusal
names the only launch paths and the drain → retire → archive → compose recovery. The name
conflict (shipped with archive) names the holder and offers archive only for retired holders.
Tests: `tests/actionable-refusals.test.ts` (four cases). Contract §18.


### Item 5 (I1/I11/P-C) — legacy files + doctor, committed

The loader reports `legacyFiles` (config.json/teams.json) without blocking activation; a
missing project.json names them in the refusal. The activation footer warns when they exist.
New read-only `/manifold-doctor` (src/doctor.ts): phase 1 without a Store open reports config
mode/digests, legacy files, stored-vs-running digest match from the SQLite file and the broker
reference; phase 2 reports the active session (whoami + transport). It never migrates or
writes. Tests: `tests/loader-legacy.test.ts` (warn, missing-pointer message) and
`tests/doctor.test.ts` (healthy, stale digest, legacy + no-write byte check, unloadable root).
Contract §19.


### Item 7 (I13) — claims are advisory, committed

Contract §6 and both skills now state that claims are assignment-time coordination metadata, not
a filesystem lock: they decide who may be *assigned* a path, not who may write it; a live session
can still write a claimed or accepted path, so coordinators verify artifacts against the report.
No code and no write fence (explicitly out of scope).


## Message retention cap (2026-10-28)

The durable store had no bound on `messages`: every send/ack kept its body forever (live: 868
rows, all processed). Added a configurable retention policy:

- **Config**: `limits.maxStoredMessages` (optional, default **200 000**, range 1 000..10 000 000)
  in `project.json`; the shipped project sets it explicitly. Absent means the default applied in
  code, so user documents are never rewritten with a default.
- **Policy**: keep the newest `max` **processed** messages; prune older ones (and their
  `operations` receipts, which FK them) oldest-first in batches of 500. Unread mail and its
  receipts are never pruned — the schema triggers enforce it
  (`retain_messages WHEN OLD.processed_at IS NULL`, `retain_receipts` only for unread messages).
- **Triggers**: existing databases are migrated once, on the first open, by comparing the stored
  trigger SQL (no DDL in steady state).
- **Triggers of the pass**: at activation (a read; a write only when over the cap) and after every
  1000 acks. Retention never changes the ack result.
- **Tests**: `tests/retention.test.ts` — cap keeps the newest, unread never pruned, activation
  prune, receipt pruned with its message while unread receipts stay protected, idempotency.
- **Gate**: `npm run check` passed; `npm test` **400 pass, 1 opt-in NATS skip, 0 failed** (401).
- **Live**: rebind changed (limits digest only; policy `4220ccac` unchanged), all digests match,
  both triggers updated, 0 live attempts, 0 active teams, 868 messages retained (under the cap).

Trade-off recorded: a pruned message loses its body and its operation receipt. This is the
owner-requested bound; the contract now states it.

