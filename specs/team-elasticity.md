# Bounded team elasticity — contract

Status: **normative contract**, revised 2026-10-27. This is the authoritative
behavioral contract for bounded team elasticity. Implementation file lists,
detailed tests, staged mechanics and the full removal inventory are deliberately
outside this contract; this document makes no implementation or activation claim.
Direction relayed by pm-1 as an owner rule (revision 811) is treated as the
requested design constraint; no independent owner verification is claimed.

## 1. Single capability model

One model only: `compose`, `scale`, `retireOwn`. Lead full scope is a
permission grant inside that model, not an actor/converger exemption. A PM gets
only its declared scope. No `mayCreateTeam`, `mayScaleTeam`, `mayRetireTeam`,
null-owner fallback or dual-read. `team.compose` is the only creation path;
`team.create`, `team.propose`, `team.propose-change`, dispatch auto-proposal
and `mayProposeTemplate` are deleted final; no replacement op remains.

## 2. Permissions

```ts
Compose = { templates: Id[], topologies?: TopologyMode[] }
Scale = { templates: Id[], scope: 'own' | 'all' }
Permission = {
  mayAssign: boolean, mayDispatch: boolean,
  compose?: Compose, scale?: Scale,
  retireOwn: 'none' | 'own' | 'all'   // default none
}
```

Strict schema rejects old permission keys. `scale.scope:'own'` and
`retireOwn:'own'` require `team.createdBy===actor`; `'all'` is the lead's
full scope. `compose.topologies` absent denies an explicit topology override;
no override uses the template topology. Unknown templates are
`INVALID_REQUEST`; missing capability is `DENIED`.

## 3. Ownership and one owner channel

`teams.created_by TEXT NOT NULL`; migration backfills from `teams_history`
`event='created'` actor. Any unattributable team fails closed and is named; it
must be drained/retired and given an explicit declared creator mapping before
retry. No NULL/empty-owner path, no global fallback for null. `created_by` is
immutable; a creator trigger rejects empty. `TeamSchema.createdBy` is required.

The `<=1` distinct human-facing-agent rule is enforced in `validatePolicy`
(`src/policy.ts`), not only composition: two distinct agents with
`humanFacingRole` are `INVALID_REQUEST: More than one human-facing agent.` A
plain-policy test covers one accepted and two rejected without composition.
`creation_intents.proposed_by`/members are immutable for reconcile authority.

## 4. Compose authority, actor, pool, launch

- Default size = `max(bounds.minMembers, memberSlots.length)`; requested size
  must be `bounds.minMembers..effectiveMax`.
- Authority to compose is the `compose` permission for that template; role names
  confer nothing by themselves. The converger is a **topology slot filled from the
  pool** — a composer need not occupy it. Finalize is unchanged: only the assigner
  finalizes, and for hub/mesh the assigner must be a current member holding the
  converger role, so a non-converger composer cannot finalize that team's work.
- **PM-composable templates are exactly `research-elastic` and `eng-elastic`,
  both idle-retire.** `pm`, `pm-work` and `eng` are lead-only create and
  owner-retire; no owner-mode template is composable by a PM. A PM compose of any
  other template is `DENIED`; owner-mode refusal remains as defense.
- Only declared `policy.agents` are allocated; no minting. Membership never
  exhausts a seat: allocation prefers an agent in no team and shares an
  already-committed agent when no free one fits (the PM layout relies on it). When
  launching, agents with a live attempt are excluded, the composer excepted;
  agents reserved by open creation intents are always excluded (dispatch intents
  store `members_json`, not `team_members`). Exhaustion:
  `LIMIT: No available agent fills template role <role>.`
- Compose of an owner-mode template requires the owner channel: the human-facing
  role, or any role granted `retireOwn: 'all'` so the composer can retire what it
  creates. Everything else is `DENIED: Delegate cannot compose an owner-mode
  template it cannot retire.` Owner-mode retire policy remains; no stranded team.
- `launch:true` creates the active team/launch rows. `launch:false` is active
  with members and a reconciled active intent, no launch rows/attempts; it cannot
  relaunch (`CONFLICT: Creation intent is already reconciled`). No third path.
- Every launched role (pm, architect, engineer, reviewer, researcher) must have an
  approved launch profile; missing is
  `INVALID_REQUEST: Launch profile is not owner-approved: <id>.`

## 5. Template headroom

`count` remains a per-role maximum; `maxCount` is an optional expanded ceiling
`>= count`. `slotMax=sum(maxCount ?? count)`; require `slotMax >= minMembers`;
effective max is `min(bounds.maxMembers, caps.maxMembersPerTeam, slotMax)`.
Do not require `slotMax >= maxMembers`; slotSum<max and slotMax>max are both
valid. `validateScale` cannot remove the last effective hub/mesh converger.
Example: research-elastic/eng-elastic slots sum 6, bounds 4..6.

## 6. Limits, caps, quota and projection

`project.json` (primary-only) has required
`limits:{maxActiveAttempts:20,reservedAttempts:1}`; `maxActiveAttempts` is
removed from profiles/policy. Blueprint caps: `maxTeams:8`,
`maxMembersPerTeam:8`, `maxActiveAssignments:16`,
`maxClaimsPerAssignment:4`, `meshMaxRounds:3`. Message retention: `maxStoredMessages`
(default 200 000, project limits) keeps the newest processed messages; at activation and every
1000 acks, older processed messages beyond the cap are pruned in bounded batches, oldest first.
Unread mail is never pruned. Pool: exactly 25 declared
agents (current 7 + arch-2/3 + eng-3..8 + rev-2/3 + research-1..8); role/team
`researcher`/`research` and researcher profile. Composition stays: single-agent
profiles are selected/composed at activation to form the pool; exact partition is
an open lead decision. No runtime minting.

Claims are **assignment-time coordination metadata, not a filesystem lock**: a claim decides
who may be *assigned* a path, not who may write it. A live session can write a claimed or
accepted path without any conflict, and Manifold keeps no file-level audit. Coordinators must
verify artifacts against the assigned report; the one-writer rule is a conduct obligation.

Arithmetic: baseline 7 + research 5 + engineering 5 = 17 steady; +3 headroom =
20; +1 human reserve = 21 absolute. No 18th attempt; pool exhaustion
`No available agent fills template role` is distinct from attempt
`Active-attempt limit reached`. Bind/compose share one projection:
deduped live attempts + unresolved requested/launching/uncertain launches +
`launched`/`uncertain` rows with no attempt at or after their `requested_at` + intent
reservations + compose new members; bind excludes
the binding agent's own launch row, then counts it once. Reserve only for the
human-facing binding/new actor, never merely because the lead is in baseline.
Ladder 20→24→40 only after live evidence and zero-work rebind; never mid-flight.
Limits are digest-covered/rebind-guarded and checked in OrgCore, Store and
Database; a stale `limitsDigest` is `STALE_POLICY`.

The only per-owner cap implemented is `maxTeamsPerOwner` (team quota, shipped value 2),
applied on compose and following the team creator. The proposed per-owner member and
active-assignment quotas (8/6) are **not** implemented. Global caps remain first.

## 7. Topology and proposals

Override only at compose; template/topology/converger are immutable after create.
Report/finalize use the stored `team.topology`, not `template.topology`.
Rebind validates stored topology; validation is NEW at the rebind insertion point
because the current range does not check it. `team.propose-change` is **deleted
finally**: protocol schema, op union, dispatch table, spec text and tests;
there is no replacement op or proposal table. Capacity/scale requests travel as
ordinary messages or assignments.

## 8. Scale-down release and recovery

Remove uses decision/external/record transactions; never close inside a write
transaction. The decision transaction requires scale scope, no active assignment,
no unresolved launch, no live attempt without a Manifold pane, and no pane open
for another team. It durably records `requested_at/actor/request/state='planned'`
plus a 60s `release_lease_until`; no `teams_history` row is written here.
External close runs outside SQLite; shared tabs stay open. Record revalidates the
candidate set and effective request, sets `left_at`, closes panes, ends the
attempt, records `coordinator_releases` and one receipt/history row.

Adoption after a lost request is allowed only after the lease expires, with no
receipt, via the decision's lease check and the record's CAS on
`(release_actor,release_request)`;
concurrent losers and old requests fail `CONFLICT`. During the lease adoption is
`CONFLICT: Member release is in progress; wait for its lease.` The caller's own
live attempt is refused. W6 crash-window attempt-audit undercount is closed by the durable
planned attempt: the decision persists `release_attempt` on the planned pane rows, so a
retry can still end and audit the attempt the lost request planned, and when it already
ended the history marks the release `attempt release unverified (the planned attempt ended in
a lost window)`. The planned intent still prevents duplicate or false closure. A close that
**fails** returns an error to the caller, its intent is cleared so a retry can proceed, and an
attempt ended inside that known failure is not re-attributed (W6 covers the unreported crash
window only).

## 9. Rebind, migration, human role

Schema v3 adds mandatory `created_by`, release/lease columns, limits metadata,
immutable team/intent triggers; the creator trigger lands in stage B. Migration
requires zero live attempts, backfills from history, fails closed naming
unattributable teams, drops/recreates the immutable team trigger, and sets
version 3. No pool/proposal table. Rebind still requires zero live attempts,
assignments, claims, pending launches and waiting expectations; it validates
topology, the creator of every still-active team (it must stay declared), retire
scope and the limits digest. v3 is forward-only;
never reset.

`humanFacingRole` cannot change through composition or normal rebind. The stored
role is adopted once, while it is still unrecorded (first `Store` open, or the first
rebind on a database that predates the column), and that adoption is written into the
rebind audit reason as `[adopted human-facing role <role>]` — adoption is recorded,
never silent. Once recorded, any rebind that would change it is `CONFLICT`.
`org.blueprint` is renamed `org.teams.config` with no alias.

## 10. Composition stays

`allow_multi_profile`, `active_profiles`, `src/loader/compose.ts`,
`src/loader/selected.ts`, load call sites and composition tests are retained and
tested. The shipped configuration uses a single profile (`pm-managed`, 25 agents), so
composition is available but not exercised by it; single-agent profiles would be
composed at activation to form the pool. Cost: merge/conflict/digest/rebind semantics
and multiple profile sources. Exact profile partition remains a lead decision.

## 11. No-legacy policy

Superseded fields, ops, files, shims and compatibility branches are deleted, not
preserved. Retained durable rows/audit tables/phases/receipts are never deleted.
The exact removal inventory, file list, tests and stages are implementation
mechanics outside this contract. `team.propose-change` is deleted final; there
is no replacement op or advisory authority. Old `maxActiveAttempts`
fixture usage, `org.blueprint` docs and old permission constructions are removed from
code, fixtures, skills and the shipped profiles; historical plan documents under `docs/`
may still describe them. Repo hygiene scans `src`, `skills`, `tests`, `examples` and the
shipped profiles; README/USAGE/docs/specs are line-capped, not content-scanned.

## 12. Acceptance invariants

The contract is satisfied only when both implementation files remain <=700 lines
(`npm run check`); neither spec carries a `.<ext>:<line>` citation; every slash-containing
citation resolves unless `tests/spec-citations.test.ts` lists it as planned or removed
(slashless mentions and symbols are not checked); the plan references this contract one-way;
absence/hygiene/negative tests exist; and the two-file split has no content loss (review
checklist). No connection,
acknowledgment, progress or plan document is proof of runtime behavior or owner
acceptance. Retained history/audit/phases/receipts and the shared-session guard
remain binding.

## 13. Decided vs owner-only

Decided: single model; mandatory created_by/backfill; policy uniqueness; limits
20/1 and caps 8/8/16/4/3; pool 25; one projection with attempt-anchored seat release;
human-only reserve; two-transaction scale release/lease; composition retained;
hygiene gates split; no legacy.

Owner-only: exact single-agent profile partition for the pool; the per-owner member and
active-assignment quotas 8/6 (not implemented; the team quota 2 `maxTeamsPerOwner` is);
pane-identity observation; a full W6 attempt journal beyond the durable
`release_attempt`; batch resize; separate humanFacingRole migration. Future 24/40 ladder
values require live evidence and a zero-work rebind.

## 14. Activation transport

Activation requires a reachable NATS broker. The preflight resolves the connection profile and
connects with a 2000 ms bound **before any binding is written**; a missing reference or an
unreachable broker refuses activation with `TRANSPORT_DEGRADED` (naming the environment
variable) and leaves no attempt behind. A project never runs on a transport that was never
connected; a connection that drops later is reported as `degraded` state, not as a silent
activation. The inbox subscription is established during activation, and a failed subscription
closes the connection and refuses activation.

## 15. Assignment liveness

Work is assigned only to a reachable agent. Liveness is evaluated **at assignment time**:
`live` (an open attempt), `pending` (a launch in flight, or a launched/uncertain row with no
attempt since its request and younger than two minutes), `unreconciled` (a never-bound launch
older than that window) or `dead`. `assign`/`dispatch` refuse the last two with an
actionable message, and dispatch selection never falls back to a dead member. The seat
projection keeps its own unbounded rule, so an unreconciled row still holds a seat until it is
reconciled or relaunched. This is not a lease: an agent that dies after assignment still
stalls, and an attempt row that never ended counts as `live` (remedy: release or reconcile).

## 16. Self-describe (whoami)

`whoami` is a read that answers, for the bound agent: identity and role; effective permissions
(compose templates/topologies, scale templates/scope, mayAssign, mayDispatch, retireOwn); the
agent's active member teams with its role and converger flag; its non-terminal assignments
(limit 20) with `nextAction`; and capacity — active teams vs the global cap, the per-owner
quota `null` for the human-facing role (bounded by the global cap), seats vs
`maxActiveAttempts` plus the human-facing reserve, and the agents whose launches are
unreconciled. It writes nothing. `status` and `whoami` expose the binding; other reads do not.

## 17. Team archive

`team.archive` is the only transition out of `retired` (terminal). It requires retire authority
(`own` for the creator, `all` for the owner channel), sets `archived_at`, writes one history
row and returns the team; a second archive returns the team without another row, and the same
`requestId` replays. Only a retired team can be archived. Archived teams release their name:
the compose name check ignores archived holders and, for any other holder, names the holder id
and state with the remedy (`archive it or pick another name` for a retired holder, `pick
another name` otherwise). Archived teams count toward no quota and never return to service.

## 18. Actionable refusals

Permission refusals name the acting role, the target, the governing field and its current value
(`teams.permissions.<role>.compose.templates`, `.mayAssign`, `.mayDispatch`,
`.scale.templates`/`.scale.scope`, `.retireOwn`), plus the creator when scope decides. A
stale policy or limits digest tells the operator to run `/manifold-rebind` before activating.
An already-created/unlaunched team's `team.launch` refusal names the only valid launch paths
(proposed intent, or compose with `launch:true`) and the drain → retire → archive → compose
recovery. Name conflicts name the holder id and state and offer archive only for a retired
holder.

## 19. Legacy config files and doctor

Legacy `.pi/manifold/config.json` and `teams.json` are **never read**. Their presence is
reported (loader `legacyFiles`, the activation status line and `/manifold-doctor`) and does not
block activation while `project.json` exists; when `project.json` is absent the refusal names
the legacy files. `/manifold-doctor` is read-only and runs in two phases: phase 1 (no Store
open) reports the config in use, legacy files, stored-vs-running policy/blueprint/limits
digests read directly from the SQLite file and the broker reference; phase 2 reports the active
session (identity, permissions, capacity, transport). It never migrates, writes or activates.

## 20. Removal (exact, high level)

Delete old permission fields `mayCreateTeam`/`mayScaleTeam`/`mayRetireTeam`/
`mayProposeTemplate`; `team.create`/`team.propose`/`team.propose-change` (final
deletion; no replacement); nullable/empty-owner branches; optional journal human-role shim; old
`org.blueprint`; tracked `.pi/manifold/config.json`, `teams.json`,
`profiles/manifold.json`, `profiles/research.json` and catalog entries;
idle `profile-compose` cleanup is strictly last after pm-work zero-live/zero-work;
stale research session dirs after zero live attempts; test fixtures and docs that
construct the old model. Retain composition code/tests, durable history, audit
tables, phases, receipts, and the shared-session guard.
