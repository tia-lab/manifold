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


## Independent review — first pass, fixes applied (2026-10-27)

An independent reviewer (separate Pi session, deepseek-flash, max thinking) audited the
whole implementation against the contract with its own probes. Report:
`/tmp/review-report.md`. Seventeen findings; fixes applied in this commit.

Fixed in code:

1. **Compose now seats the composer.** The composing actor is exempt from the live-seat
   exclusion and is preferred for the topology converger slot; every other slot still
   prefers a different free agent. A PM can therefore compose its own squad while running.
2. **Topology overrides are fully gated and validated.** Any explicit override needs
   `compose.topologies`; `validateTopology` is now exported and called on the effective
   topology (converger must be a slot, mesh rounds within the blueprint cap).
3. **Owner-mode templates cannot be composed by a delegate** that could not retire the
   result: allowed only for the human-facing role or a role with `retireOwn: 'all'`.
4. **Scale-remove revalidates before recording.** The record transaction refuses if an
   assignment or an in-flight launch appeared for the member during the external close.
5. **Scale-remove refuses to end the caller's own live attempt.**
6. **Scale-remove refuses a member with an unresolved launch.**
7. **Scale-remove refuses a live attempt Manifold did not provision** instead of silently
   orphaning it.
8. **Scale-add uses `maxCount` headroom** and the effective team ceiling, so elastic teams
   can grow past their declared slot counts.
9. **The human-facing role is stored and immutable across rebinds.** `metadata.human_role`
   is added idempotently for existing databases; a rebind that would change it is
   `CONFLICT`.
10. **Creation intents are immutable** (`immutable_intent_content` trigger, so reconcile
    authority cannot be rewritten).
12. **`OrgCore.assertCurrent` compares the limits digest** as well as policy and blueprint.
13. **Blueprint slot validation matches the contract**: `maxCount >= count`, and the slot
    ceiling (not the declared sum) must reach `minMembers`.
15. **Operator-facing docs realigned**: README permission model, USAGE example, layer-2
    doc and the skill's reconcile line.
16 (partial). **`team.drain` refuses while a member release is planned.**
17 (partial). Raw `throw new Error` replaced with `ManifoldError`; dead coordination
    exports removed. The plan's five named test files remain absent; equivalent coverage
    lives in `tests/team-elasticity-contract.test.ts` (composer seat, topology gate,
    owner-mode refusal) and `tests/team-elasticity-hardening.test.ts` (headroom growth,
    self-removal, pending launch, drain guard, rebind role, intent immutability).

Deferred, requiring an owner decision or a later increment:

11. **Policy-level human-facing uniqueness** (contract §3) is still enforced only in
    composition. Enforcing it in `validatePolicy` breaks 20 fixtures that legitimately
    declare several `lead` agents, so it needs a fixture migration plus contract review.
14. **Pool size and lead scope** remain 15 identities and three templates; the contract's
    25-identity/17-attempt arithmetic is not reachable from the shipped profile.
16 (rest). Lease-based adoption of an orphaned release intent is still unimplemented.

Executed evidence: `npm run check` passed; `npm test` **333 passed, 1 opt-in NATS skip,
0 failed** (334). Live database remains v3 and activated; no live op was run for this batch.


## Independent review — second pass, fixes applied (2026-10-27)

Second review report: `/tmp/review-report-2.md`. Verdict on the first fix batch: 10 PASS
(compose seat, topology gate, record revalidation, own attempt, unresolved launch,
unprovisioned attempt, headroom, intent immutability, limits digest, blueprint validation,
hygiene), 2 CHALLENGE, 2 partial, plus three new defects in the fixes themselves.

Fixed in this batch:

- **N1 (high, shipped config).** No template slot declared a launch profile, so
  `team.compose` with its default `launch:true` always failed. Every slot a launch seats
  now names its approved profile (`pm`, `architect`, `engineer`, `reviewer`, `researcher`);
  the `lead` slot of `pm`/`eng` carries none because the bound lead is seated by the
  composer and never launched — a config that grants those templates to another role must
  declare one. The live database was rebound to the new blueprint.
- **N2 (owner-mode vs retire).** Compose and retire used different rules, so a delegate
  with `retireOwn: 'all'` could compose an owner-mode team and never retire it. Both now
  use one check: human-facing role or `retireOwn: 'all'`.
- **N3 (regression).** `rebindPolicyTo` wrote `metadata.human_role` without ensuring the
  column existed, so a rebind on the live v3 database failed. The rebind now adds the
  column idempotently before reading or writing it.
- **N4.** The stored human-facing role is adopted once — by `Store` while it is still
  empty, or by the first rebind — and never afterwards. The live database now stores
  `lead`.
- **N5.** Any `team.scale` mutation is refused while a member release is planned, not just
  `team.drain`.
- **N6.** The record transaction re-plans the pane/tab candidate set and refuses when it
  changed during the external close.

Executed evidence:

- Live rebind after the profile fix: policy `63fa62e5…` unchanged (blueprint-only change),
  `changed: true`, version 3, policy/blueprint/limits all match the running configuration,
  `human_role = lead`, 0 active teams, 0 live attempts.
- `npm run check` passed; `npm test` **332 passed, 1 opt-in NATS skip, 0 failed** (334).
- `tests/team-lifecycle.test.ts` updated: its `lead` role is `retireOwn: 'none'`, which is
  what the test's "owner policy" assertion always meant.

Still owner-deferred: policy-level human-facing uniqueness (#11), pool size and lead scope
(#14), lease-based adoption of an orphaned release intent (#16 remainder). The plan's five
named test files remain absent; coverage lives in `team-elasticity-contract` and
`team-elasticity-hardening`.


## Owner-authorized hardening: owner channel, full pool, lease adoption (2026-10-27)

The owner chose all three recommended options and they are implemented:

- **#11 (policy-level human-facing uniqueness).** `validatePolicy` now refuses more than one
  agent holding `humanFacingRole`, so the single owner channel cannot arrive through an
  inline profile or a rebind. Fixtures migrated to one human-facing agent each: the
  termination suite keeps a single `lead` (shared across teams, other member is a worker),
  the watchdog suite composes its second team from a new `worker-first` template so the
  worker reports first, and the composition tests now assert the plain-policy refusal.
- **#14 (pool and lead scope).** The shipped profile declares **25** identities
  (added `arch-3`, `eng-5..8`, `rev-3`, `research-5..8`) and the lead's `scale` covers
  every template with scope `all`, so the owner can scale down a PM-composed elastic team.
  Policy `63fa62e5…` → `4220ccac…`, blueprint → `f0aed9ba…`, rebound at the release
  boundary; metadata matches the running configuration, 25 agents, 0 teams, 0 live attempts.
- **#16 (lease adoption).** A member release refuses while another release holds a live
  lease (`CONFLICT: Member release is in progress; wait for its lease.`), may adopt an
  expired one, and the record transaction CASes on the intent it wrote
  (`release_state='planned'` + actor + request), so a losing adoption fails closed. A failed
  external close clears the intent, so a retry remains possible instead of waiting out the
  lease. New test: live lease blocks, expired lease is adopted and the pane closes.

Executed: `npm run check` passed; `npm test` **333 passed, 1 opt-in NATS skip, 0 failed**
(335). Live database: version 3, all digests match, `human_role=lead`.

Remaining limits are unchanged: W6 attempt-audit undercount between external close and
record (reduced, not removed by adoption), and live launch/termination/watchdog timing.


## Independent review — third pass, findings fixed (2026-10-27)

Third report: `/tmp/review-report-3.md`. Verdicts on the second batch: N1/N3/N4 PASS with
wording challenges, N2 CHALLENGE (contract text), N5 CHALLENGE (claim false for remove),
N6 PARTIAL (one window fixed, two open), plus one **high** regression of my own.

Fixed in this batch:

- **R-Store (high, regression).** Adopting the owner role ran a no-op `UPDATE` on **every**
  `Store` open, so activation opened a write transaction, waited out `busy_timeout` and
  died with a raw `database is locked` under contention (the concurrency suite). Adoption
  now reads first and writes only while the role is genuinely unrecorded.
  `tests/store-open-writes.test.ts` installs an aborting `BEFORE UPDATE ON metadata`
  trigger and opens a store, proving no write occurs once adopoted; `tests/concurrency.test.ts`
  passed 5/5 consecutive runs.
- **N6-c (medium).** The record transaction compared only the close *target*, so an attempt
  rebound during the external close was recorded as closed while the new attempt stayed
  live. It now compares the whole re-planned candidate set (target **and** attempt) and
  refuses with `CONFLICT`.
- **N6-a (medium-low).** A second open pane for the member (sorting before the planned one)
  was invisible to the single-row plan and was left open for a removed member. The record
  now refuses when the member has more than one open pane.
- **N5.** `releaseMember` only honoured the *target* member's lease, so another member's
  release could start during a planned one. It now refuses while any other member of the
  same team holds a live release lease; add/drain already refused. The evidence claim is
  corrected to "while a lease is live" (an expired lease stays adoptable, on purpose).
- **N4 (challenge).** Reverting adoption was not an option: a v3 database that predates the
  column could never migrate without it. The adoption now happens once and is written into
  the rebind audit reason (`[adopted human-facing role X]`), so it is recorded rather than
  silent; `tests/policy-rebind.test.ts` asserts the audit text. Changing an *already
  recorded* role remains `CONFLICT`.
- **R6.** A stale limits digest now reports `STALE_POLICY` (a rebind reconciles it) instead
  of `STORAGE_UNAVAILABLE`; version/project/root stay storage errors.
- **R5 (docs).** `USAGE.md` no longer lists `maxActiveAttempts` as a manifest/profile field
  and `docs/layer2-organization.md` names `team.compose`, not the removed `team.create`.
- **N1/N2 wording.** The evidence says "every slot a launch seats" and names the inert
  `lead` slot; the contract now states the shared owner-mode rule (human-facing **or**
  `retireOwn: 'all'`) instead of the false "non-owner is denied".

Executed: `npm run check` passed; `npm test` 340 tests, 1 opt-in NATS skip, 0 failed;
concurrency suite 5/5. No digest change, so the live database needs no rebind.

Still open (unchanged, previously reported): R1 last-converger removal, R2 stored topology
inert, R3 attempt projection, R4 scale-add occupancy, W6 crash window between close and
record.


## Independent review — fourth pass, findings fixed (2026-10-27)

Fourth report: `/tmp/review-report-4.md`. All six earlier changes passed, with five
challenges and the four still-open contract findings. Fixed in this batch:

- **R6 ordering.** Version/project/root are checked first (`STORAGE_UNAVAILABLE`, with the
  limits difference mentioned in the message); only an otherwise matching database reports
  a stale limits digest as `STALE_POLICY`.
- **N6-a (guard liveness).** Duplicate open panes are now refused at *decision* time, before
  any lease is written, so a member with duplicate panes no longer blocks add/drain/remove
  behind a fresh 60 s lease; the record-time guard remains as defence. Closing the full pane
  set automatically is deliberately left to manual reconciliation or team retirement.
- **N5 (expiry).** `team.scale add` and `team.drain` now refuse only while another release
  *lease is live*; an abandoned expired intent no longer deadlocks the team. Test covers
  refuse-then-drain-after-expiry.
- **R1 (medium-high).** `validateScale` refuses removing the last member holding the stored
  topology's converger role ("Cannot remove the last <role> member; the team could no longer
  finalize"). Test: 3-member hub, drop the converger → `CONFLICT`.
- **R2 (medium-high).** Reporting and finalizing now use `team.topology` (the stored
  override) instead of `template.topology`; the template only supplies the default. Test:
  sequential template composed with a permitted hub override, non-member assigner finalizes
  → `DENIED`.
- **R3 (medium).** One shared seat projection (`src/storage/seats.ts`) counts live attempts,
  `requested`/`launching`/`uncertain` launches and `launched` rows that have not bound,
  deduplicated by agent. Composition and `Store.bind` both use it (bind excludes its own
  claimed seat). Tests: uncertainty counted once in both states, and a launched-unbound seat
  refusing another bind at the ceiling.
- **R4 (low).** `team.scale add` refuses an agent holding a live attempt
  (`CONFLICT: Agent has a live attempt and cannot be scaled in`). Test included.
- **R-Store residual.** The single remaining activation write (first adoption) is wrapped:
  contention reports `BUSY` and the half-built database handle is closed instead of leaking
  a raw SQLite error.
- **Docs.** `USAGE.md` examples no longer carry the removed `maxActiveAttempts` field (the
  copyable example now loads), the composition prose states limits are project-level,
  `specs/team-elasticity-plan.md` uses the implemented owner-mode rule, and
  `specs/team-elasticity.md` §9 describes the audited one-time adoption instead of a
  `fromHumanFacingRole` journal that does not exist.

Executed: `npm run check` passed (700-line cap included); `npm test` **346 passed, 1 opt-in
NATS skip, 0 failed** (347). New suites: `tests/topology-authority.test.ts`,
`tests/seat-projection.test.ts`; extended `team-scale-release` and `team-elasticity-hardening`.

Still open: **W6** (crash between external close and record can undercount the ended attempt;
the pane is still closed once and the history says so), and automatic closure of duplicate
panes (refused with a reconciliation message rather than closed).


## Independent review — fifth pass, findings fixed (2026-10-27)

Fifth report: `/tmp/review-report-5.md`. All ten previous changes passed; the new findings
were a **high** seat-accounting regression of my own plus four smaller gaps.

- **S1 (high, regression).** The shared projection counted every `launched` row forever, so a
  seat was never released after its agent bound and the attempt ended. A launched/uncertain
  row now holds a seat only while **no attempt started at or after its `requested_at`**;
  once the agent binds, the attempt is the seat and its end frees it.
  Live measurement (read-only): the live database has 54 `launched` rows for 14 agents and
  **0 live attempts** — the old projection reported **14 phantom seats** at a ceiling of 20;
  the fixed projection reports **0**. New tests: a bound-then-finished launch releases its
  seat (a second agent can bind afterwards), and an unbound launch still holds the last seat.
- **S2 (medium).** `team.scale add` with `launch:true` now runs the same seat preflight as
  compose (`LIMIT` before any launch row), with a test that also asserts no launch row exists.
- **S3 (medium-low).** The converger removal guard now collects converger roles from the
  team's topology **and every phase topology**, so a phase-level hub/mesh converger cannot be
  removed either. Test: `sequential` with a `reported: hub/lead` phase → removing the last
  `lead` member is `CONFLICT`.
- **S4 (low-medium).** Every documented project file now validates against
  `ProjectFileSchema`: the two inline examples and the three catalog (pointer) examples carry
  the required `limits`. Probe over all five JSON project blocks in `USAGE.md`: 5/5 pass
  (previously 3 failed).
- **S5 (low).** The first-adoption write is classified as `BUSY` only for busy/locked
  failures; any other error keeps its own diagnosis (after the handle is closed).
- **W6 (text).** The release history no longer says a bare `attempt ended: false`; it says
  `unverified (a lost close window may have ended it)`, so an operator is not misled.
- **N6-a wording corrected:** the decision-time duplicate guard keeps add/drain available for
  *pre-existing* duplicates; a duplicate that appears **during** the close is caught by the
  record guard and does hold the lease until it expires (as the report noted).

Executed: `npm run check` passed; `npm test` **349 passed, 1 opt-in NATS skip, 0 failed**
(350). Live database untouched (no digest change, no rebind); its seat projection is now 0/20.


## Independent review — sixth pass, findings fixed (2026-10-27)

Sixth report: `/tmp/review-report-6.md`. S1–S4 and the W6 text passed; the remainders were
small, except the duplicate-pane deferral the report called operationally incomplete.

- **Duplicate panes (was deferred).** The member release now plans **every** open pane and tab
  of the member (`planMember` selects the ordered set), closes them all and CASes each row, so
  a duplicate is released instead of refused. The decision- and record-time "more than one
  open pane" guards are gone. Test: a second open pane is closed by the same release, both
  rows carry `closed_at`, and the member leaves.
- **S5 (low).** The adoption failure is classified by SQLite result code (5/6 → `BUSY`), not
  by message text, and any other failure becomes `STORAGE_UNAVAILABLE` with the original
  detail instead of a raw `ERR_SQLITE_ERROR`.
- **S2 residual (low).** `team.launch` (`prepare`) now runs the seat preflight before any
  launch row, using the same projection and the actor's reserve; the launch service receives
  the limits through the core. Normal retries are unaffected (their `requested` rows already
  hold seats), while a legacy intent with no rows can no longer launch past the ceiling.
- **S3a (low).** Converger protection applies only to hub/mesh topologies (and their phases);
  a declared `convergerRole` on a sequential/relay topology no longer blocks removals.
- **S3b (low).** `validateTopology` refuses nested `phases` (`INVALID_REQUEST`) instead of
  storing a rule that `effectiveTopology` would never apply. Test included.
- **W6 wording (low).** The history distinguishes three cases: `attempt ended: true`,
  `attempt release unverified (a lost close window may have ended it)` when a live attempt was
  planned, and `attempt ended: no live attempt at decision` when none was.
- **Contract.** §8 states the W6 deferral explicitly, including the `attempt release
  unverified` history text and the owner-deferred durable planned-attempt journal.

Executed: `npm run check` passed; `npm test` 350 tests, 349 pass, 1 opt-in NATS skip, 0 failed.


## Independent review — seventh pass, findings fixed (2026-10-27)

Seventh report: `/tmp/review-report-7.md`. Multi-pane release, S5, S3a and S3b passed; the
report found a wrong `team.launch` preflight, a dead W6 branch with a false contract claim,
an extended-errcode gap and missing regression tests.

- **`team.launch` preflight (medium-low).** The check now counts unseated members only for a
  row-less (legacy/hand-crafted) intent; when rows exist, `prepare` launches just the
  `requested` ones, whose seats are already counted. A mixed intent with a `failed` member no
  longer refuses a legitimate retry.
- **W6 durable planned attempt (medium).** The decision now persists `release_attempt` on the
  planned pane rows (`COALESCE(?,release_attempt)`, so a crash retry keeps the lost request's
  attempt). The record reads it **before** the CAS closes the rows, ends a still-live planned
  attempt and audits it, or — when it already ended — records
  `attempt release unverified (the planned attempt ended in a lost window)`. The column is
  part of the fresh schema and is added to existing databases on every open
  (`ensureOrgSchema`), not only on the migration path. The contract §8 now says W6 is closed
  by this journal instead of claiming a deferral.
- **S5 extended codes (low).** Busy classification masks the extended result code
  (`errcode & 0xff`), so `SQLITE_BUSY_RECOVERY`/`SQLITE_LOCKED_SHAREDCACHE` are `BUSY`.
- **CAS message (low).** A rewritten release intent now reports
  `Provisioned pane was already closed or its release intent changed.`
- **Regression tests added** for the lost-window retry (`attempt release unverified`), two
  panes in one tab (`closed 2 pane(s), 1 tab(s)`), the duplicate-pane close and the nested
  phase refusal. The v3 migration test now expects `release_attempt`.

Executed: `npm run check` passed; `npm test` 353 tests, 352 pass, 1 opt-in NATS skip, 0 failed.
Live database untouched (schema column is additive; no rebind needed).


## Independent review — eighth pass, findings fixed (2026-10-27)

Eighth report: `/tmp/review-report-8.md`. W6 crash recovery, `team.launch`, S5 and the CAS
message passed; two lifecycle findings and a set of contract overclaims remained.

- **Failed close (low-medium).** The compensating clear after a failed external close now also
  clears `release_attempt`, so a later release reports `attempt ended: no live attempt at
  decision` instead of claiming a lost window for an attempt that ended after a known failure.
  Test: failed close → attempt ends normally → later release is `no live attempt at decision`.
- **Concurrent first opens (low-medium).** `addColumn` now treats `duplicate column name` as
  success after re-checking the column, and wraps any other `ALTER` failure as
  `STORAGE_UNAVAILABLE` with the original detail. Test: three child processes open the same
  database (with `release_attempt` dropped) concurrently; all exit 0, the column exists.
  Reproduced 3/3 runs (the reviewer saw one raw `duplicate column name` failure in six rounds).
- **Live database.** Opened once at this boundary: `release_attempt` added (14 columns),
  metadata unchanged (`policy 4220ccac`, `blueprint f0aed9ba`, `limits 71d5531a`,
  `human_role lead`), 0 live attempts, 0 active teams.
- **Contract corrections** (the report's item 4):
  - §6.2: only `maxTeamsPerOwner` exists; the 2/8/6 per-owner member/assignment quotas are
    stated as **not implemented**.
  - §9: rebind validates topology, creator agents, retire scope and the limits digest — the
    non-existent "quotas, proposed-intent creators" claim is gone.
  - §10: composition is retained and tested, but the shipped configuration uses a single
    profile, so it is not exercised by it.
  - §11: hygiene scans `src`, `skills`, `tests`, `examples` and the shipped profiles; docs
    are covered by the Markdown gate.
  - §13/plan: the per-owner quota is marked proposed-not-implemented; the plan states the
    shipped lead permissions (`compose` pm/pm-work/eng, `scale` every template scope `all`).
- **CAS message test** added (a rewritten release intent reports the intent change).

Executed: `npm run check` passed; `npm test` 355 pass, 1 opt-in NATS skip, 0 failed (356).


## Independent review — ninth pass, findings fixed (2026-10-27)

Ninth report: `/tmp/review-report-9.md`. The failed-close clear, the ALTER fix and the
corrected contract sentences mostly passed; five remainders were fixed.

- **Partial close (low-medium).** `addColumn` is now the exported `ensureColumn`, and the
  failed-close path is documented for what it is: the caller sees the failure, the intent is
  cleared so a retry proceeds, and an attempt ended inside that *known* failure is not
  re-attributed (W6 covers the unreported crash window). The misleading "leaves nothing
  closed" comment and the contract §8 now say exactly that.
- **Deterministic column-race proof (low).** `tests/schema-ensure-column.test.ts` drives
  `ensureColumn` with a stub: a losing ALTER that leaves the column present is success, one
  that leaves it missing is `STORAGE_UNAVAILABLE`, and an existing column is never altered.
  The three-process test remains as an integration smoke test; the reviewer was right that it
  passed on the old code and proved nothing by itself.
- **Creator validation (§9 overclaim).** Rebind now refuses a target that undeclares an active
  team's creator (`CONFLICT: … undeclared creator …`), so §9's "creator agents" claim is true.
  Test: compose an active team, replace the creator identity, rebind → refused.
- **Per-owner quota wording (§6.2/§13/plan).** The implemented `maxTeamsPerOwner` (team quota,
  shipped value 2) is now distinguished from the **not implemented** member/active-assignment
  quotas (8/6) in all three places.
- **§11 hygiene scope.** States precisely that old constructions are removed from code,
  fixtures, skills and the shipped profiles, that historical plan documents under `docs/` may
  still describe them, and that README/USAGE/docs/specs are line-capped rather than
  content-scanned.
- **§12 citations.** The plan's dead `src/storage/org/ownership.ts` row now points at
  `src/storage/org/core.ts` plus the compose quota, and the stale `validateTopology (42-71)`
  range is gone.

Executed: `npm run check` passed; `npm test` 359 pass, 1 opt-in NATS skip, 0 failed (360).


## Independent review — tenth pass, findings fixed (2026-10-27)

Tenth report: `/tmp/review-report-10.md`. The partial-close boundary, creator validation and
the ensureColumn branch test passed; the plan still overclaimed and stale citations remained.

- **Plan quotas.** §6.2 now states what is implemented (`maxTeamsPerOwner`, team quota,
  shipped 2, enforced on compose) and marks `maxOwnedMembers` (8) and
  `maxOwnedActiveAssignments` (6) as **not implemented**. The §13 line
  no longer calls the implemented team quota "proposed".
- **Citations.** All **92** `file.ts:line-range` citations in the plan were reduced to
  path/symbol references, so they cannot rot silently. `tests/spec-citations.test.ts` now
  proves that every implementation file the plan cites exists, that the contract's citations
  exist, and that the plan references the contract one-way (the contract never names the plan).
  Test-suite names in the plan remain proposals until the suites exist; §12 says so.
- **Creator message.** The refusal now names the remedy: "retire the team or keep the agent
  declared".
- **ensureColumn proof.** The stub test now covers five branches: losing ALTER with the column
  present (and asserts the exact DDL), ALTER leaving it missing, existing column (no ALTER),
  missing table (no ALTER), and a busy re-check that must still return `STORAGE_UNAVAILABLE`.
- **§12 wording.** "All citations are real" is replaced by what is machine-checked
  (implementation citations + one-way reference + line cap) and what remains a review
  checklist (two-file split content loss).

Executed: `npm run check` passed; `npm test` 364 pass, 1 opt-in NATS skip, 0 failed (365).


## Independent review — eleventh pass, findings fixed (2026-10-27)

Eleventh report: `/tmp/review-report-11.md`. The citation test under-proved its claim and the
plan still described designs the code does not implement.

- **Citations.** The remaining 9 line-suffixed plan citations, the contract's
  `src/policy.ts:40-65` and the `coordination-3b:191-212` shorthand are gone; neither spec now
  contains a `file:line` reference. `tests/spec-citations.test.ts` now asserts four rules:
  no citation carries a line number; every plan citation exists unless it is in the explicit
  `PLANNED` (four proposed suites) or `REMOVED` (four deleted files) sets or is a glob; every
  contract citation exists (same allowlist); the plan references the contract one-way. §12
  states exactly those rules and that symbols are not checked.
- **Plan overclaims corrected:** the actor need not occupy the converger slot (pool fills it);
  the pool prefers free agents and shares committed ones (no "exclude occupied teams");
  `reservedAgents()`/`suggestMembers` replaced by the actual reserved-intent read; the seat
  projection is the S1 predicate (no attempt at/after `requested_at`); scale refusals use the
  implemented messages; report/finalize already use `team.topology`; rebind validates the
  stored topology, active creators, retire scope and limits digest (no `fromHumanFacingRole`
  journal, no "composition is removed"); every slot a launch *seats* carries a profile, with
  the inert `pm`/`eng` lead slot named; `maxTeams` citation points at `compose.ts`.
- **Contract overclaims corrected:** allocation no longer claims to exclude occupied teams or
  live attempts unconditionally (free-first, sharing, launch-only live exclusion, composer
  exempt); the release CAS is described as the decision lease check plus the record CAS on
  actor/request; "creator agents" is scoped to still-active teams.

Executed: `npm run check` passed; `npm test` 365 pass, 1 opt-in NATS skip, 0 failed (366).

