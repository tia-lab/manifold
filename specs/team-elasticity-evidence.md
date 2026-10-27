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
