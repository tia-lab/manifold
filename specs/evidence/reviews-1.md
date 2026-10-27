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
