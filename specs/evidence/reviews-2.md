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
