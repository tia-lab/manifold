# Bounded team elasticity — implementation mechanics

Status: **mechanics plan only**, revised 2026-10-27 by arch-1 under assignment
`3eea4626-3d33-43d0-95ed-7600a1f79724`. This plan implements the contract in
`specs/team-elasticity.md` (one-way reference; the contract is authoritative and
does not depend on this file). Direction relayed by pm-1 as an owner rule
(revision 811) is treated as the requested design constraint; no independent
owner verification is claimed. No implementation, source, test, profile or Git change is made; baseline is the current dirty tree. **No legacy compatibility is retained.**

## 1. Single contract and authority model

One model only: `compose`, `scale`, `retireOwn`. The lead gets full scope inside
that model; a PM gets only its declared scope. No `mayCreateTeam`, `mayScaleTeam`,
`mayRetireTeam`, null-owner fallback, or dual-read.

| Capability | Meaning | Grant |
| --- | --- | --- |
| `compose` | Create a team from an approved template and allocate declared identities. | `compose.templates`; actor owns the new team. |
| `scale` | Add/remove one member. | `scale.templates` + `scope:'own'|'all'`; `own` requires `createdBy===actor`. |
| `retireOwn` | Drain/retire. | `'own'` requires `createdBy===actor`; `'all'` is global. |

The lead uses `compose.templates` containing every approved template,
`scale:{templates: all, scope:'all'}`, and `retireOwn:'all'`. A PM uses explicit
template lists, `scope:'own'`, and `retireOwn:'own'`. **Full scope is permission
only, not an actor/converger exemption:** a lead role cannot occupy a `pm`
converger slot. For a pm-converger template the lead must have a PM compose (or
use a lead-converger template); lead compose of `research-elastic`/`eng-elastic`
is `DENIED`, PM compose succeeds. A test covers this. Checks are code-first:
actor/role (`src/policy.ts:68-71`), permission (`src/storage/org/core.ts:71-74`),
ownership/state, quota, effects. Skill text never enforces authority.

`team.compose` is the **only creation path**. `team.create`, `team.propose`,
`team.propose-change`, the dispatch auto-proposal path, and
`mayProposeTemplate` are deleted (Removal §14). `dispatch` only chooses an
existing active team; no capacity returns
`DENIED: No active matching team; compose explicitly.` `team.scale` stays one
add/remove per request (`src/types/protocol.ts:36-40`). There is no proposal op
or proposal table. **Composition stays:** `allow_multi_profile`/`active_profiles`,
`src/loader/compose.ts`, `src/loader/selected.ts`, load call sites and composition
tests are retained; single-agent profiles are handpicked/composed at activation
to form the pool, then runtime compose allocates from it.

## 2. Permission schema (only the new model)

Replace `PermissionSchema` (`src/types/org.ts:109-116`) with:

```ts
const TeamScope = z.enum(['own', 'all']);
export const ComposePermissionSchema = z.strictObject({
  templates: z.array(Id).min(1).max(64),
  topologies: z.array(TopologyModeSchema).max(4)
    .refine(v => new Set(v).size === v.length, 'Duplicate topology mode.').optional(),
});
export const ScalePermissionSchema = z.strictObject({
  templates: z.array(Id).min(1).max(64),
  scope: TeamScope,
});
export const PermissionSchema = z.strictObject({
  mayAssign: z.boolean().default(false),
  mayDispatch: z.boolean().default(false),
  compose: ComposePermissionSchema.optional(), // absent = no compose
  scale: ScalePermissionSchema.optional(),     // absent = no scale
  retireOwn: z.enum(['none', 'own', 'all']).default('none'),
});
```

- Strict schema rejects old keys; tests must assert that absence, not merely new
  keys.
- `compose` always creates an actor-owned team. `topologies` absent means an
  explicit `topology` request is `DENIED: Role cannot compose with topology
  overrides.`; no override uses the template topology.
- `compose.templates`/`scale.templates` must resolve to known templates
  (`src/teams-blueprint.ts:186-193`); unknown is `INVALID_REQUEST`.
- Delete `mayProposeTemplate`; no code path remains. The active
  `.pi/manifold/profiles/pm-managed.json` is rewritten to this model in the same
  change (no byte-equivalence claim). Old profiles are deleted (§14).
- Refusal codes: unrelated owner `DENIED: Only the team creator may scale this
  team.` / `...retire this team.`; missing capability
  `DENIED: Role cannot compose this template.` / `Role cannot scale this team.`
  / `Role cannot retire this team.`; old permission key is `INVALID_REQUEST`
  (strict object).

## 3. Ownership: created_by is mandatory

`teams.created_by TEXT NOT NULL` is required. The migration adds the column with a
temporary empty default only to make SQLite ALTER possible, then backfills from
`teams_history`:

```sql
UPDATE teams SET created_by = COALESCE((
  SELECT h.actor FROM teams_history h
  WHERE h.team=teams.id AND h.event='created'
  ORDER BY h.seq LIMIT 1), '') WHERE created_by='';
```

- Any remaining empty creator fails closed: migration rolls back with
  `CONFLICT: Team <id> has no attributable creator; drain/retire and provide a
  declared creator mapping before migration.` It names every such team; it never
  invents a creator. The operator must retire the team and supply an explicit
  declared-agent mapping before retry; retired rows remain retained.
- A `require_team_creator` trigger rejects `''` on insert; `created_by` joins the
  immutable team-content trigger. `TeamSchema.createdBy` is `Id` (not nullable);
  `OrgCore.team` reads it directly. Remove every `?? null`, null-owner fallback
  and global-path-for-null branch.
- All new teams are created by `team.compose`, which sets the server-derived
  actor. No `createdBy` request field exists.
- **One human-facing identity.** Move composition's `<=1` human-facing check
  from `src/loader/compose.ts:121` into `validatePolicy`
  (`src/policy.ts:40-65`): count agents whose role equals `humanFacingRole`; more
  than one is `INVALID_REQUEST: More than one human-facing agent.` This is a
  policy invariant, not a permission fallback, and is required by the reserve and
  one-owner assumptions. Test both accepted one and rejected two.
- `creation_intents` currently has only a delete-retain trigger
  (`src/storage/schema.ts:73-77,141-142`); because reconcile authority trusts
  `proposed_by`, add `immutable_intent_content` for
  `id,team,template,members_json,proposed_by` (state/outcome remain mutable).
  Test direct updates abort.
- `requireScale(actor,team)` uses `scale.templates` and `scope`;
  `requireRetire(actor,team)` uses `retireOwn` and `createdBy`. No `isOwner`
  fallback. Owner-mode templates remain owner-only policy; delegated templates
  use `idle` (`src/storage/org/teams.ts:109-111`).
- Audit: `createdBy` in `TeamSchema`, `org.teams`, and retained
  `teams_history`/`creation_intents` rows.

## 4. Compose: actor, default, pool, reservation, launch, recovery

`TeamComposeSchema` is the replacement creation op (`src/types/protocol.ts:31-40`,
`src/storage/org/dispatch.ts:23-25`):

```ts
{ op:'team.compose', requestId, template, name?, size?, topology?, reason,
  launch: z.boolean().default(true) }
```

1. **Default size** = `max(bounds.minMembers, memberSlots.length)`; requested
   size must be `bounds.minMembers..effectiveMax`, where
   `effectiveMax=min(bounds.maxMembers,caps.maxMembersPerTeam,slotMax)` and
   `slotMax=sum(maxCount ?? count)`. Outside is `INVALID_REQUEST: Compose size is
   outside the template capacity.`
2. **Actor/converger.** For effective hub/mesh, the actor must be a declared
   agent whose role is a template slot and must occupy `convergerRole`;
   allocation reserves that slot first. Otherwise `DENIED: Composing actor must
   occupy the topology converger role.` This applies to the lead too: full scope
   grants template permission, not a converger exemption. Explain: hub finalize
   requires a current converger (`src/teams.ts:81-105`) and finalize requires the
   assigner (`src/storage/org/assignments.ts:149`); a lexical PM-1 choice would
   make PM-2 unable to finalize (`DENIED: Hub aggregation is exclusive to the hub
   role.`). For sequential/relay the actor is optional; prefer it if its role
   fits.
3. **Pool.** Only declared `policy.agents` (`src/types/policy.ts:6-8`); no mint.
   Exclude members of proposed/forming/active/draining teams and agents with live
   attempts, except the actor. Reserve members in unreconciled
   `creation_intents.members_json` (`src/storage/org/assignments.ts:86-92`,
   `src/coordination.ts:300-308`); add `reservedAgents()` and include it in
   `suggestMembers`/dispatch allocation. Exhaustion:
   `LIMIT: No available agent fills template role <role>.`
   **Owner-mode safety:** before insert, if the template's `retirePolicy.mode`
   is `owner` and the actor can neither retire by role (human-facing) nor by permission
   (`retireOwn: 'all'`), refuse `DENIED: Delegate cannot compose an owner-mode template
   it cannot retire.` Owner-mode retire policy remains; no stranded team.
4. **Topology.** Override only when `compose.topologies` explicitly lists the
   mode; validate with exported `validateTopology`
   (`src/teams-blueprint.ts:42-71`). Store per team; after create it is immutable
   (`src/storage/schema.ts:109-110`). No post-create topology/converger/template
   change; scale changes members only; retire/recompose for a new shape.
5. **launch true** creates the active team and launch rows; `Store.execute`
   finishes launches (`src/storage/store.ts:209-226`). Inside the composing
   transaction, preflight the shared `attemptProjection` from §6.1: distinct live
   agents + launch rows in `requested/launching/uncertain` + `launched` rows whose
   agent has no live attempt (deduped by agent; a launched+live pair counts once)
   + agents reserved by other open intents + new unbound members. Cap is
   `limits.maxActiveAttempts`, plus the reserve only when the **new team includes
   the human-facing identity or the actor is human-facing**—not merely because
   the lead appears in the baseline projection. Over cap is
   `LIMIT: Active-attempt limit reached; retire a team or reduce compose size.`
   Binding remains authoritative (`src/storage/store.ts:104-113`). Definite partial
   failure leaves the active team and failed rows; no auto-rollback/blind retry;
   recover by `drain`+`retire` (after zero work) or removing no-pane members, then
   compose again. Uncertain launch requires reconcile.
6. **launch false** creates an active team with members and a reconciled
   `active` intent, no launch rows/attempts. `team.launch` is
   `CONFLICT: Creation intent is already reconciled.` No relaunch by design; use
   `launch:true` or retire/recompose. This avoids a proposed/forming orphan after
   definite failure.
7. **Scale launch plumbing.** `LaunchEnvironment.requireScale(actor)`
   (`src/storage/launch.ts:196-203`) becomes `requireScale(actor,team)`;
   `assertPermission` loads `intent.team`. Create launch uses
   `requireCompose(actor,template)` (no `requireCreate`). This lets a scoped
   owner scale/launch its own team; unrelated PM/worker `DENIED`.
8. **Reconcile authority.** `team.reconcile` (`src/storage/launch.ts:208-211`)
   allows the owner/operator or `intent.proposedBy===actor` with current relevant
   scale/compose authority. Unrelated PM:
   `DENIED: Only the intent creator or owner may reconcile this launch.`
   `proposed_by` is protected by the new immutable trigger (§3).
9. **Researcher profile.** Current PM profile has no researcher profile
   (`.pi/manifold/profiles/pm-managed.json:331-384`); `profileFor` requires it
   for every unbound member (`src/storage/launch.ts:114-119`). The rewritten
   profile adds
   `researcher = {kind:"pi", executable:"/home/tia/.bun/bin/pi",
   model:"deepseek/deepseek-flash", cwd:".", arguments:["--thinking","high"],
   newTab:false, timeoutMs:60000}`; elastic slots use `profile:"researcher"`.
   Missing profile is `INVALID_REQUEST: Launch profile is not owner-approved:
   researcher.`

## 5. Headroom compatible with the current slot contract

Current `count` is a per-role maximum; current validation allows slot-sum in
`[minMembers,maxMembers]` (`src/teams-blueprint.ts:148-153`), including
slotSum<max. Preserve that:

```ts
MemberSlotSchema = { role, count (default 1), maxCount?: 1..16 >= count, profile? }
slotMax = sum(maxCount ?? count)
require slotMax >= bounds.minMembers
effectiveMax = min(bounds.maxMembers, caps.maxMembersPerTeam, slotMax)
```

- Do not require `slotMax >= maxMembers`; slotSum<max is retained and
  slotMax>max is accepted (total bound wins). Tests cover both.
- `validateTeamMembers` (`src/coordination.ts:59-103`) uses per-role
  `maxCount ?? count` and total `bounds.minMembers..effectiveMax`.
- `validateScale` remove (`src/coordination.ts:109-158`) adds: cannot remove the
  last effective hub/mesh converger (`CONFLICT: Cannot remove the last converger
  for this topology.`).
- Example: `research-elastic` slots pm 1, architect 1, researcher 2..3, reviewer
  1; `slotMax=6`; bounds 4..6 (not 4..7). Existing fixed templates remain
  `max=min`.
- `team.scale add` uses `effectiveMax` and at least one role's
  `maxCount ?? count` headroom; otherwise `LIMIT: Template member cap already
  reached.` (`src/storage/org/teams.ts:210-229`).

## 6. Limits, caps and per-owner quota

### 6.1 Project limits: one authority per number

Add a required, primary-only `limits` block to `project.json` (pointer and inline
project), never to a profile:

```ts
// src/types/limits.ts (NEW)
export const LimitsSchema = z.strictObject({
  maxActiveAttempts: z.number().int().min(1).max(256),
  reservedAttempts: z.number().int().min(0).max(1),
});
export type Limits = z.infer<typeof LimitsSchema>;
```

`maxActiveAttempts` is removed from `ManifestSchema`
(`src/types/policy.ts:26`) and `ProfileSchema` (`src/types/profile.ts:39`); no
default, derived ceiling, profile override or unbounded fallback exists. The
loader reads `limits` from `project.json`, attaches `limits`/`limitsDigest` to
`LoadedConfiguration` (`src/loader/load.ts:118-164`,
`src/loader/index.ts:286`), and `Store`/`OrgCore` hold the loaded limits. The
metadata row and `policy_rebinds` audit gain `limits`/`from_limits`/`to_limits`
(`src/storage/schema.ts:157-160`, `src/storage/database.ts:17-28,125-152`), so a
limits change is digest-covered and rebind-guarded. Carry `limitsDigest` through
`LoadedConfiguration` and compare it in `OrgCore.assertCurrent`
(`src/storage/org/core.ts:67-70`), `Store.currentPolicy`
(`src/storage/store.ts:92-96`) and `Database.checkMetadata`
(`src/storage/database.ts:88-98`); a stale limits test is required. Composition
remains, but limits are project-level and primary-only; no profile can override
them.

**Binding lead policy (revision 819):**

```json
"limits": { "maxActiveAttempts": 20, "reservedAttempts": 1 }
```

Caps remain in the blueprint: `maxTeams:8`, `maxMembersPerTeam:8`,
`maxActiveAssignments:16`, `maxClaimsPerAssignment:4`, `meshMaxRounds:3`.
Pool: exactly 25 declared agents (current 7 + arch-2/3 + eng-3..8 + rev-2/3 +
research-1..8); role `researcher`, team `research`, researcher launch profile.
Profile composition remains active: the 25 are formed by composing single-agent
profiles at activation (exact profile partition is an open lead decision);
runtime compose then allocates from the pool.
These values are binding now; an owner override is a later zero-work rebind,
never a profile override.
No runtime identity minting. Pool exhaustion (`LIMIT: No available agent fills
template role <role>.`) is distinct from the attempt ceiling
(`LIMIT: Active-attempt limit reached; ...`).

**Arithmetic assertion:** baseline 7 + research 5 + engineering 5 = **17
steady**; 17 + 3 headroom = `maxActiveAttempts` **20**; 20 + 1 human reserve =
**21 absolute**. No 18th attempt exists. The lead's 13 = 10 steady + 3 transient.
Runtime growth past 20 is not expected; the ladder is **20 now, 24 then 40 only
after live evidence** (clean compose+dismantle, zero leaked panes/attempts, no DB
contention) and a zero-work rebind; never mid-flight.

**One projection for bind and compose** (`src/storage/store.ts:104-113`):
`attemptProjection` is the deduped union of live agents, launch rows in
`requested`/`launching`/`uncertain`, `launched` rows whose agent has no live
attempt, agents reserved by open intents, and (compose only) new unbound members.
At bind, exclude the binding agent's own launch row, then add the binding agent
once; a launched+live pair counts once and a launched-unbound window counts once.
Bind cap is `maxActiveAttempts`, plus the reserve only when the binding agent is
human-facing. Compose cap adds the reserve
only when the new team includes the human-facing identity or the actor is
human-facing; the lead merely appearing in the baseline does **not** grant the
reserve to a PM compose. Denial is atomic with no team/launch row. Two PMs
composing concurrently must not both pass a check only one can satisfy;
`host.mutate` serialization plus pending rows/intents enforces that.

### 6.2 Per-owner quota

Add optional `maxTeamsOwned`, `maxOwnedMembers`, `maxOwnedActiveAssignments`
to `CapsSchema` (`src/types/org.ts:101-107`); absence = no per-owner limit.

- Applies to a non-human-facing target-team creator. The lead's own teams are
  global-caps-only. When the lead scales/assigns into a PM-owned team, the PM
  creator's quota still applies; the lead may scale down/retire but not bypass.
- Enforce on all creation paths: compose, and scale-add (target creator's member
  quota). With `team.create`/`team.propose` removed, no other creation path
  exists. Count one seat per active `team_members` row plus members of owned
  proposed intents without persisted members; do not dedupe shared agents.
  Active-assignment quota is checked in `createAssignment` for assign/dispatch
  (`src/storage/org/assignments.ts:17-33`).
- Refusals: `LIMIT: Per-owner team quota reached (<n>/<max>).`,
  `LIMIT: Per-owner member quota reached (<n>/<max>).`,
  `LIMIT: Per-owner active-assignment quota reached (<n>/<max>).`
- Global caps first: `maxTeams` (`src/storage/org/teams.ts:26-27`),
  `maxMembersPerTeam` (`src/coordination.ts:70-74`), `maxActiveAssignments`
  (`src/storage/org/assignments.ts:24-25`), `maxClaimsPerAssignment`
  (`:22-23`). Attempts are separately governed by project `limits` (§6.1),
  never a profile or derived ceiling.
- No pool quota: the finite declared pool + attempt cap bound it. Audit via
  `created_by`, `org.teams`, and count-bearing refusals.

## 7. Topology and proposals

- Override only at compose; `compose.topologies` absent denies an explicit
  override. Template/topology/converger immutable after create
  (`src/storage/schema.ts:109-110`).
- Report/finalize currently use `template.topology`
  (`src/storage/org/assignments.ts:131-139`, `:165-169`); change to
  `team.topology`. **NEW** topology validation in rebind must be inserted after
  template resolution at `src/storage/database.ts:213-217`: current
  `:209-232` validates template/member/profile/retire only, not stored topology.
  Tests must assert this new path.
- **Proposal ops are removed.** `team.propose-change` and its advisory history
  path (`src/storage/org/teams.ts:210-229`) are deleted; no proposal table, no
  capacity reservation, no rebind authority. There is no advisory proposal
  mechanism to retain.

## 8. Scale-down release, receipt and recovery

Replace `team.scale remove` (`src/storage/org/teams.ts:50-71`), which only sets
`left_at`, with the retire-style decision/external/record split; never close
inside a write transaction.

1. **Decision transaction.** Require scale scope/ownership, replay receipt if
   any, validate active team/member/minimum/converger, no active assignment
   (`:67-69`), no unresolved launch (`src/storage/launch.ts:382-385`), and no
   pane open for another team (exact guard `src/storage/terminate.ts:78-83`).
   If this team owns a pane and the member is active elsewhere, refuse; if it owns
   no pane and the member is active elsewhere, allow membership-only removal; if
   no pane/no other team but a live attempt, fail
   `CONFLICT: Member has a live attempt not provisioned by Manifold; stop it.`
   Durably mark open panes with
   `release_requested_at, release_actor, release_request, release_state='planned'`.
   **No `teams_history` write here:** PK `(actor,request_id)`
   (`src/storage/schema.ts:25-30`) would collide with the final row.
2. **External close.** `planMember` returns only this member's panes/tabs and
   attempts; shared tabs stay open. `TerminationService.execute` runs outside
   SQLite (`src/storage/terminate.ts:99-102`); named absence is accepted; other
   failure is `STORAGE_UNAVAILABLE`, nothing recorded.
3. **Record transaction.** Re-plan; require same candidates, same effective
   `release_request`, no new assignment/launch. Changed:
   `CONFLICT: Scale-down candidates changed; nothing is recorded as closed.`
   Otherwise set `left_at`, close panes (`closed_at/closed_by/close_request/
   release_state='closed'`), end the attempt
   (`src/storage/terminate.ts:117-138`), record `coordinator_releases`, and let
   `host.mutate` write one receipt and one `scale_remove` history row
   (`src/storage/org/core.ts:154-165`).
- **Lost/duplicate request: lease boundary.** The decision transaction sets
  `release_lease_until = now + RELEASE_LEASE_MS` (60 s). A new scale-remove for
  the same team/agent may adopt an orphaned planned intent only when the lease
  has expired, no `org_operations` receipt exists for its old
  `(release_actor,release_request)`, and a CAS on
  `(release_actor,release_request,release_lease_until)` succeeds. During the
  lease, adoption is `CONFLICT: Member release is in progress; wait for its
  lease.` A losing concurrent adoption is
  `CONFLICT: Member release adoption raced; retry.` The old request's record
  transaction checks its actor/request/lease and fails if adopted. Crash-before/
after-close, lost id, duplicate receipt, foreign same-id, concurrent adoption and
  caller-own-attempt cases are tested.
- **Ordering.** `drain`, `retire` and other scale ops return
  `CONFLICT: A member release is already pending; reconcile before retrying.`
  Retire keeps zero-work plan (`src/storage/org/teams.ts:100-123`) and refuses a
  pane whose member is **live** in another non-retired team:
  `CONFLICT: Retirement would close a live session shared with another active team.`
  At zero-live (sessions stopped normally) closure is allowed; the guard is never
  bypassed. A completed member release leaves the team active.
- **Own attempt:** `CONFLICT: Refusing to end the caller's own live attempt
  during scale-down; stop this session after handing off.`
- **W6 gap deferred:** a crash after close but before record can undercount
  attempt audit (existing note `src/storage/org/teams.ts:156-160`); planned
  intent prevents duplicate/false closure; a durable attempt-audit table is a
  separate decision.
- **Scale-add occupancy.** Scoped add rejects a member in another non-retired
  team or with a live attempt (except the actor):
  `CONFLICT: Agent is already allocated to another active team.` /
  `CONFLICT: Agent has a live attempt and cannot be scaled in.` Lead
  `scope:'all'` may explicitly add a shared member; removal follows the
  shared-membership/pane guard.

## 9. Rebind, v3 migration, triggers, human role

- **Schema v3** adds `teams.created_by NOT NULL DEFAULT ''` (temporary default,
  backfilled and trigger-guarded), release columns
  `release_requested_at/release_actor/release_request/release_state/release_lease_until`, indexes,
  the updated `immutable_team_content` trigger, `immutable_intent_content`, and
  the `metadata.limits`/`policy_rebinds.from_limits/to_limits` audit columns
  (`require_team_creator` is added in stage B)
  (`src/storage/schema.ts:1,10-16,73-77,90-97,109-110,141-142,156-160`;
  `src/storage/database.ts:17-28`).
- Migration order: validate version/project/root/policy; require zero live
  attempts; add columns/indexes; backfill `created_by` from
  `teams_history` created actor; fail closed naming unattributable teams;
  drop/recreate `immutable_team_content` including `created_by`; create the
  immutable intent trigger; set version 3/blueprint; commit
  (`src/storage/org/schema.ts:19-43`). The `require_team_creator` trigger is
  **stage B**, after `team.compose` replaces the old create path; stage A
  fixtures use direct SQL and exercise no runtime team creation. Tests upgrade
  v1/v2 and assert `created_by`, immutable intent/team content and the stage-B
  creator trigger.
- No pool/proposal table. Pools are static manifest agents; release intent is the
  nullable columns above. A v2 DB with live work is not migrated/activated.
- **Limits are a separate authority.** `limits` comes from required primary
  `project.json`, not a profile; `maxActiveAttempts` is removed from
  `ManifestSchema` (`src/types/policy.ts:26`) and `ProfileSchema`
  (`src/types/profile.ts:39`). `LoadedConfiguration` carries `limits` and
  `limitsDigest` (`src/loader/load.ts:118-164`; `src/loader/index.ts:286`);
  `Store` uses them for bind and compose (`src/storage/store.ts:76-113`).
  `RebindTarget`/`policy_rebinds` include limits; a 20->24 change requires a
  rebind and fails while live (`STALE_ATTEMPT`). No profile override, derived
  ceiling or unbounded default is accepted.
- Rebind requires zero live attempts/assignments/claims/pending launches/waiting
  expectations (`src/storage/database.ts:198-208`). Add **NEW** topology
  validation after template resolution at `src/storage/database.ts:213-217`
  (current `src/storage/database.ts:209-232` does not validate topology); validate
  `created_by` against declared agents, retire scope, quotas, proposed-intent
  creators and the new limits digest. No null-owner branch.
- **humanFacingRole is strict.** Composition is removed, so it cannot change
  there. Normal rebind requires `RebindTarget.fromHumanFacingRole`
  (`src/storage/database.ts:125-152`), captured from
  `loadActiveConfiguration` before `applyForward`, and carried in the journal
  (`src/loader/commands/journal.ts:32-35`,
  `src/loader/commands/shared.ts:104-120,405-421`, call sites
  `src/loader/commands/profiles.ts:116,194,241,288,344`). `rebindPolicyTo`
  refuses a change with
  `CONFLICT: Policy rebind cannot change the human-facing role; use the
  owner-authorized migration path.` **No optional legacy parse:** old journals
  lacking the field are refused `CONFLICT: Legacy journal lacks the
  human-facing role; recover or discard.` `recoverJournal`
  (`src/loader/commands/journal.ts:148-160`) refuses before forward/rollback. A separate
  owner-authorized role migration is an open decision.
- `org.blueprint` is renamed to `org.teams.config` with no alias; old op is
  `INVALID_REQUEST`. Update `src/types/protocol.ts:106`,
  `src/storage/org/dispatch.ts:16`, `src/storage/org/reads.ts:53-55`,
  `skills/manifold/SKILL.md:85`, README/USAGE/specs/tests.

## 10. Exact file list

**NEW**

| Path | Purpose |
| --- | --- |
| `specs/team-elasticity.md` + `specs/team-elasticity-plan.md` | Normative contract + this mechanics plan; the two claimed writes. |
| `src/types/limits.ts` | `LimitsSchema`/`Limits`: required project limits, reserve range. |
| `src/storage/org/ownership.ts` | `requireCompose`, `requireScaleTeam`, `requireRetireTeam`, `ownedCounts`, `assertOwnerQuota`, `reservedAgents`, `attemptProjection`. |
| `src/storage/org/compose.ts` | `composeTeam`: actor/converger, default size, pool+intent reservation, topology, quota, limits/reserve preflight. |
| `tests/team-elasticity-contract.test.ts` | No-legacy permissions, actor/default, reservation, quota, topology-absent, launch-false. |
| `tests/team-ownership.test.ts` | Mandatory created_by, attribution/backfill, unrelated/worker denial, human-role/rebind. |
| `tests/team-scale-release.test.ts` | Two-transaction release, history/receipt/adoption, pane/team guards, scale-add. |
| `tests/team-compose-launch.test.ts` | Researcher profile, launch, partial/uncertain recovery, scale plumbing, reconcile. |
| `tests/team-topology-override.test.ts` | Stored override, post-create immutability, new rebind topology check. |
| `tests/team-blueprint-headroom.test.ts` | slotSum<max, slotMax>max, maxCount, effective max. |
| `tests/team-migration-v3.test.ts` | v1/v2 migration, created_by backfill/fail-closed, triggers, limits metadata, absent tables. |
| `tests/team-limits.test.ts` | Required limits, bind reserve, atomic at-ceiling compose, concurrent compose, pending-launch counting, distinct pool LIMIT, 20->24 rebind ladder. |

**MODIFIED**

| Path | Surface |
| --- | --- |
| `src/types/policy.ts` | Remove `maxActiveAttempts` (26); limits are project-level. |
| `src/policy.ts` | Restore human-facing uniqueness validation (40-65); test one/two owners. |
| `src/types/profile.ts` | Remove `maxActiveAttempts` (39); add required `limits` to inline project; no profile ceiling. |
| `src/types/org.ts` | `maxCount` (24-28); owner caps (101-107); new permissions (109-116); required `createdBy` (177-183); remove unused proposal types. |
| `src/types/protocol.ts` | `TeamComposeSchema` (31-40); remove create/propose/propose-change (31-35,79-83,84-88,127); `org.teams.config` (106); unions (100-131); remove proposal result. |
| `src/teams-blueprint.ts` | `validateTopology` export (42-71); slotMax/effective max (148-153); compose/scale refs (186-193). |
| `src/coordination.ts` | `validateTeamMembers` (59-103); `validateScale` (109-158); reservation (273-308). |
| `src/storage/org/core.ts` | Permission/ownership (71-98); `limits`/`limitsDigest`; reservedAgents/attemptProjection; receipt/history (154-165). |
| `src/storage/org/teams.ts` | Compose-only create; scale split/adoption (50-85); retire guards (100-123); remove `proposeChange` (210-229). |
| `src/storage/org/assignments.ts` | Quota (17-33); remove dispatch auto-proposal (61-94); topology guards (131-139,165-169). |
| `src/storage/terminate.ts` | `planMember` and record with pane guard (74-138). |
| `src/storage/launch.ts` | Team-aware scale/compose launch (196-203); creator reconcile (208-211); profile requirement (114-119); scale launch uses limits/reserve preflight. |
| `src/storage/schema.ts` | v3 columns/indexes incl. `release_lease_until` (1,10-16,90-97); creator/team/intent triggers (73-77,109-110,141-142); `metadata.limits` (156-160). |
| `src/storage/org/schema.ts` | v3 ladder, created_by backfill, limits column, drop/recreate trigger (19-43); ensure (52-64). |
| `src/storage/org/dispatch.ts` | Compose op; remove create/propose/propose-change; `org.teams.config` (16,23-27). |
| `src/storage/org/reads.ts` | `teamsConfig` summary (53-55). |
| `src/storage/database.ts` | Rebind topology NEW at 213-217; creator/quota/journal/limits checks (198-232); `RebindTarget` (125-152); `policy_rebinds` limits columns (17-28). |
| `src/loader/commands/journal.ts` | Required human role; old journal CONFLICT; from/to limits in rebind (32-35,148-160). |
| `src/loader/compose.ts` | Keep composition; remove `<=1` human-facing check at 121 (moved to policy) and `maxActiveAttempts` mapping at `src/loader/compose.ts:132`; grep all src reads: compose:132, expand:66, store:111/125, policy:26, profile:39. Retain `assertCompositionSafeProfile` (150) and pool selection. |
| `src/loader/commands/shared.ts` | Keep composition imports/`compositionTarget`/selected plumbing (9-10,309-336); add role/limits journal plumbing (104-120,405-421). |
| `src/loader/commands/profiles.ts` | Keep composition import/target/guards (11,19,147,220,262,313); add role/limits at rebind sites (116,194,241,288,344); project limits writes. |
| `src/loader/index.ts`, `src/loader/load.ts`, `src/loader/commands/status.ts` | Keep `allow_multi_profile`/`active_profiles`/composition; add required `limits` pointer/load/status (index 177,187-200; load 118-175; status 262,270/280). |
| `src/loader/expand.ts` | Remove `profile.maxActiveAttempts` mapping at line 66; limits come from project. |
| `src/loader/selected.ts` | Keep selected helpers (`assertUseEntry`/`readSelected`/`assertSelectedLockConsistency`); `assertCompositionSafeProfile` is in `src/loader/compose.ts:150`; add lock-mismatch test. |
| `examples/*` | Remove old permission keys/maxActiveAttempts; add required project `limits`; update example READMEs; `tests/profile-schema` reads these. |
| `docs/architecture.md` | Update old permission/profile/config model and deleted files/ops. |
| `README.md`, `USAGE.md`, `skills/manifold/SKILL.md`, `specs/*` | New permission model; `org.teams.config`; composition stays/used; removed files/ops. |
| `src/storage/store.ts` | Load `limits`/`limitsDigest`; bind rule `maxActiveAttempts + humanFacing reserve` (76-113). |
| `.pi/manifold/profiles/pm-managed.json` | **Stage B:** rewrite in the same atomic change as schema field removal (tests copy this real profile); new permissions, pool, elastic templates, researcher profile; remove `maxActiveAttempts`; caps 8/8/16/4/3. No Stage F edit. |
| `.pi/manifold/project.json` | **Stage B atomic config rewrite:** add required `limits:{maxActiveAttempts:20,reservedAttempts:1}`; retain/add composed single-agent pool profiles and `allow_multi_profile`/`active_profiles`; remove only legacy `manifold`/`research` entries. This is the same change as schema field removal; only live DB/project activation is Stage F. |
| `tests/helpers.ts`, all org fixtures and `tests/team-*.test.ts`, `tests/creation-3c.test.ts`, `tests/teams-blueprint.test.ts`, `tests/topology.test.ts`, `tests/migration-v2.test.ts`, `tests/policy-rebind.test.ts`, `tests/profile-*.test.ts`, `tests/teams-selector.test.ts` | Rewrite fixtures for no-legacy permissions, project limits, removed ops, mandatory creator, version 3; **keep composition tests**. Remove profile `maxActiveAttempts` in `tests/watchdog.test.ts:36`, `tests/termination-idempotency.test.ts:33`, `tests/coordination-3b.test.ts:30`, `tests/escalation-dedupe.test.ts:32`, `tests/provision-3e.test.ts:56`; grep all tests; remove `team.propose-change` in `coordination-3b:191-212`. |
| `docs/layer2-organization.md` | Remove `org.blueprint` at line 164; no old op in docs. |

## 11. Test matrix (named, negatives and absence)

| File / case | Proves |
| --- | --- |
| `team-elasticity-contract`: `strict schema rejects mayCreateTeam/mayScaleTeam/mayRetireTeam/mayProposeTemplate` | No old permission model. |
| `...`: `team.create, team.propose, team.propose-change and dispatch auto-proposal are INVALID_REQUEST` | One creation path; final proposal deletion. |
| `...`: `org.blueprint is INVALID_REQUEST; org.teams.config works` | Op rename, no alias. |
| `...`: `allow_multi_profile/active_profiles compose single-agent profiles; strict invalid selection still refused` | Composition retained/used. |
| `...`: `actor/default/PM-2-first; two concurrent composes from 25-agent pool allocate uniquely (no agent twice); 10 new + 7 baseline = 17 live, 8 spare; pool exhaustion LIMIT distinct from attempt LIMIT` | Compose and concurrent pool allocation. |
| `...`: `PM compose exactly research-elastic/eng-elastic idle; pm/pm-work/eng lead-only; owner-mode denied` | PM template boundary. |
| `...`: `lead full scope cannot occupy pm converger; PM compose succeeds; lead lead-converger template succeeds` | Lead scope is permission-only. |
| `...`: `owner-mode compose needs human-facing or retireOwn all; plain delegate DENIED` | No stranded owner-mode team. |
| `...`: `plain-policy rejects two human-facing agents; one is accepted` | One owner channel. |
| `...`: `every launched pm/architect/engineer/reviewer/researcher slot has an approved profile; missing role profile is INVALID_REQUEST` | All launched roles. |
| `...`: `dispatch-proposed intent reserves identities; compose cannot reuse` | Intent reservation. |
| `...`: `compose.topologies absent denies override; no override uses template` | Fail closed. |
| `...`: `launch=false active/reconciled, no relaunch; researcher profile works` | Launch state/profile. |
| `team-ownership`: `created_by NOT NULL; empty rejected; backfill from created history` | Mandatory owner. |
| `...`: `unattributable team fails migration naming id; retired rows retained` | Fail closed. |
| `...`: `creation_intents proposed_by/members immutable` | Reconcile authority. |
| `...`: `humanFacingRole change CONFLICT; legacy journal CONFLICT; recovery refuses` | One owner channel. |
| `...`: `quota on compose/scale-add/assign; lead scaling PM team follows PM quota` | Quota coverage. |
| `team-scale-release`: `scale remove closes pane/tab and ends attempt; shared tab stays` | Real release. |
| `...`: `pane open for another team refused; membership-only shared removal` | Pane/team guards. |
| `...`: `crash before/after close, lost actor-qualified request, duplicate receipt` | Recovery/history. |
| `...`: `adoption lease blocks during lease; concurrent adoption one wins; old request conflicts; caller-own-attempt refused` | Adoption boundary. |
| `...`: `one teams_history row; no planned-row PK collision` | Receipt semantics. |
| `...`: `drain/retire/other scale blocked while planned; retire shared-session guard` | Ordering. |
| `...`: `scoped scale-add rejects occupied/live; lead shared add removal` | Occupancy. |
| `team-compose-launch`: `partial launch leaves active team/failed row; no blind retry` | Recovery. |
| `...`: `bind/compose share attemptProjection; launched-unbound window counted once; bind excludes own row; no double count` | Projection correctness. |
| `...`: `PM compose at 20 has no reserve; human-facing at 20 uses one reserve; second reserve denied` | Reserve scope. |
| `...`: `preflight includes pending launches; bind remains final` | Atomicity. |
| `...`: `compose creator reconciles; unrelated PM DENIED; scale launch team-aware` | Authority/plumbing. |
| `team-blueprint-headroom`: `slotSum<max and slotMax>max accepted; effective max wins` | Compatibility. |
| `...`: `maxCount<count/unreachable min rejected; proposeChange headroom` | Validation. |
| `team-migration-v3`: `v1/v2 backfill, trigger rebuild, creator/intent immutability, limits metadata` | Migration. |
| `...`: `live work blocks; future/policy fail closed; no pool/proposal table` | Fail closed. |
| `team-limits`: `limits required; missing/derived/profile max/unbounded default rejected` | One authority. |
| `...`: `caps are 8/8/16/4/3; maxActiveAssignments is 16` | Lead cap policy. |
| `...`: `single-profile lock mismatch is STORAGE_UNAVAILABLE; composition tests retained` | selected.ts integrity. |
| `...`: `bind at 20 denies worker; human reaches 21 once; second reserve denied` | Reserve rule. |
| `...`: `compose at ceiling atomic; bind projection includes pending launches/intent reservations; concurrent PMs one succeeds` | No overcommit. |
| `...`: `pool exhaustion LIMIT differs from attempt LIMIT; 20->24 rebind fails while live` | Ladder. |
| `...`: `stale limitsDigest is STALE_POLICY in OrgCore, Store and Database` | Limit authority. |
| `...`: `arithmetic assertion: 7 baseline + 5 + 5 = 17; +3 = 20; +1 = 21; no 18th attempt` | Walkthrough arithmetic. |
| `team-topology-override`: `stored override governs report/finalize; NEW rebind topology check` | Effective topology. |
| repo hygiene: `no config.json/teams.json/manifold.json/research.json/research SKILL` | No legacy files. |
| repo hygiene: `expand/examples/shared/status/docs no old permission/max/composition shapes` | Omissions covered. |
| repo hygiene: `tests/old ops/docs scan finds no team.propose-change/org.blueprint/maxActiveAttempts` | Full removal sweep. |
| repo hygiene (stage 0/B): `team retirement complete; pm-managed+project limits/pool rewritten in B; legacy files/ops/docs absent` | Boundary/pre-cleanup. |
| repo hygiene (stage F): `v3 live migration/activation complete; Stage 0 retirements verified; research dirs/legacy cleanup` | Deferred live stage. |

## 12. Stages A-E (new workstream with path claims; no implementation before lead acceptance; old 1→A,2→B,3→C,4→D,5→E,6→F), F deferred

| Stage | Change | Gate |
| --- | --- | --- |
| 0 | **Live boundary before A:** drain+retire `pm-work`, `pm`, `profile-compose` (profile-compose last); end the lead binding; reach zero live attempts and zero active assignments. A-E run only at this boundary in the live root; no probe/new session may open the live DB with v3 code until F; all tests use temp roots. | Stage 0 evidence: zero live/work, ordered retirement, no v3 live DB. |
| A | v3 schema: created_by/backfill, release/lease columns, limits metadata, immutable team/intent triggers, migration; **no creator trigger and no runtime team creation**; direct-SQL fixtures/temp DBs. | `npm run check`; `team-migration-v3`, `migration-v2`; v1/v2 backfill/fail-closed/immutability/limits. |
| B | New permission model + delete old fields/ops/files/journal shim/human role strict + update expand/examples/shared/status/docs + limits loader/store/bind + policy uniqueness + selected helpers + **require_team_creator trigger**; composition stays; **rewrite active `pm-managed.json` and `project.json` limits/pool in this same atomic change**; only live v3 DB/project activation waits for F. | `team-elasticity-contract`, `team-ownership`, `team-limits`, `profile-*`, `teams-blueprint`, `coordination-3b`, policy/selected lock tests; old file/op/doc/test absence only. |
| C | Headroom, compose/pool/projection/quota/topology/launch-false/limits preflight. | `team-blueprint-headroom`, `team-elasticity-contract`, `team-limits`, `team-lifecycle`; zero effects on denial/ceiling. |
| D | Scale-down release/receipt/adoption/guards; scale-add occupancy. | `team-scale-release`, `termination-3f`, `provision-3e`; no leaked pane/attempt. |
| E | Launch recovery/scale plumbing/reconcile; created_by/trigger/rebind topology/limitsDigest; fixture verification only. | `team-compose-launch`, `creation-3c`, `team-limits`, `policy-rebind`; fail-closed checks. |
| F | **Deferred live stage:** v3 migration, activation, ordered cleanup verification (Stage 0 retirements `pm-work`->`pm`->`profile-compose`, research dirs absent). | Only after A-E pass fixtures and owner sees evidence; lead authorization; zero work/live; live opt-in/owner acceptance. Not executed here. |

**Non-goals:** no automatic queue scaling/compose, scheduler, identity minting,
template creation by PMs, batch resize, post-create topology change, proposal
table, pool table, forced release, broker/service/Git, or deletion of durable
history/audit/phases/receipts. No closing non-provisioned sessions, shared panes
or shared tabs. No legacy files, fields, ops, shims or dual permission model.

**Rollback:** do not migrate the live DB until stage F; stages A-E use temp
fixtures. Once live DB is v3, old runtime rejects it
(`src/storage/database.ts:84-98`); v3 is forward-only—roll forward, never reset.
Before live migration, code/profile rollback is allowed; after it, only a forward
fix. Finish/adopt/reconcile planned member releases before rollback; retain
retired teams and audit rows.

## 13. Final walkthrough (lead limits binding; template composition proposed)

**Lead policy values are binding (revision 819); elastic template membership and
per-owner quotas remain PROPOSED/not approved.** `project.json` limits:
`{maxActiveAttempts:20,reservedAttempts:1}`. Blueprint caps:
`maxTeams:8`, `maxMembersPerTeam:8`, `maxActiveAssignments:16`,
`maxClaimsPerAssignment:4`, `meshMaxRounds:3`. Pool: exactly 25 declared
agents (current 7 + arch-2/3 + eng-3..8 + rev-2/3 + research-1..8); role/team
`researcher`/`research`; researcher launch profile. Templates
`research-elastic`/`eng-elastic` (pm 1, architect 1, researcher/engineer 2..3,
reviewer 1; bounds 4..6; hub converger `pm`; idle retire); every launched slot
carries an approved profile (`pm`, `architect`, `researcher` or `engineer`,
`reviewer`); all five launch profiles exist, and a missing role profile is
`INVALID_REQUEST`. Per-owner quota `2/8/6` is proposed, not implemented (only
`maxTeamsPerOwner` exists). Shipped lead: `compose` on `pm`/`pm-work`/`eng`, `scale` every
template scope `all`, retireOwn `all`; permission-only, so PM-1/PM-2 compose pm-converger teams. **PM-composable templates are
exactly `research-elastic` and `eng-elastic`, both idle-retire; `pm`, `pm-work`
and `eng` are lead-only create/owner-retire; no owner-mode template is
PM-composable.** PM: compose/scale those two, scale scope `own`, retireOwn `own`.

1. **Exactly two composed 6-member teams, not three.** Baseline = 7 live
   sessions: lead, arch-1, eng-1, eng-2, rev-1, pm-1, pm-2. PM-1 composes
   `research-elastic` size 6: pm-1 (actor/converger) + arch-2 + research-1..3 +
   rev-2; 5 launches, so 12 attempts (7+5). PM-2 composes `eng-elastic` size 6:
   pm-2 (actor/converger) + arch-3 + eng-3..5 + rev-3; 5 launches, so 17 attempts
   (7+10 steady). The 20 ceiling leaves 3 transient/retry slots; the owner
   reserve adds 1, so the walkthrough uses 17 steady attempts versus 21 maximum
   (17 + 3 headroom = 20; +1 reserve = 21). There is no 18th attempt. Pool 25
   leaves 8 unallocated identities. No third composed team is used.
2. PM-1/PM-2 assign work; workers report; each PM finalizes its own child. The
   two teams have 3 concurrent assignments each, within caps 16 and per-owner
   quotas; unrelated PM/worker denied; the lead sees only digests.
3. At-ceiling checks: with 20 live worker/PM attempts, a 21st non-human bind or
   compose is LIMIT and creates no team/launch; the human-facing identity may use
   the one reserve to reach 21; a second reserve use is denied. A pool shortage
   returns the distinct `No available agent fills template role` LIMIT.
4. Dismantle both teams after zero work: panes/tabs close, attempts end, one
   history/receipt row per request remains, teams retired, quotas free. No
   leaked panes/attempts; no third team.
5. Ladder: 20 is current; 24 then 40 only after live evidence and a zero-work
   rebind; a 20->24 change while live fails `STALE_ATTEMPT`; runtime growth past
   20 is not expected. Old permission/op/journal/files and profile ceilings are
   rejected or absent.

## 14. Removal (no legacy) and invariants

| Removed | Exact current surface | Replacement |
| --- | --- | --- |
| `mayCreateTeam`/`mayScaleTeam`/`mayRetireTeam`/`mayProposeTemplate` | `src/types/org.ts:109-116`; every profile/test fixture | `compose`/`scale`/`retireOwn` only. |
| `team.create`, `team.propose`, `team.propose-change` + dispatch auto-proposal | `src/types/protocol.ts:31-35,79-83,84-88,127`; `src/storage/org/dispatch.ts:23-27`; `src/storage/org/teams.ts:22-48,181-229`; `src/storage/org/assignments.ts:61-94`; `tests/coordination-3b.test.ts:191-212`; now-unused `TeamProposal`/`ProposalKind`/`proposal` result | `team.compose` only; **team.propose-change is deleted final; no replacement op**; no proposal types. Capacity/scale requests travel as ordinary messages/assignments. |
| `org.blueprint` | `src/types/protocol.ts:106`; `src/storage/org/dispatch.ts:16`; `src/storage/org/reads.ts:53-55`; `skills/manifold/SKILL.md:85`; tests/docs | `org.teams.config`; no alias. |
| Nullable/empty-owner path | `src/types/org.ts:177-183`; `src/storage/org/core.ts:91-98`; null-owner branches | NOT NULL, backfill, creator trigger; no null fallback. |
| Optional human-role journal parse | `src/loader/commands/journal.ts:32-35,148-160` | Required field; old journal CONFLICT; recover/discard. |
| **Retained composition** (not removed) | `src/loader/compose.ts`, `src/loader/selected.ts`, `src/loader/load.ts:14,86,98,108,147,155-160`, `src/loader/commands/shared.ts:9-10,309-336`, composition tests/docs | Keep `allow_multi_profile`/`active_profiles`; single-agent profiles are selected/composed at activation to form the 25-agent pool. Cost: merge/conflict/digest/rebind semantics; exact profile partition is an open lead decision. |
| `.pi/manifold/config.json`, `teams.json`, `profiles/manifold.json`, `profiles/research.json`, `profiles/research/SKILL.md`; `examples/*` legacy shapes; `docs/architecture.md` old model | tracked files/docs; `project.json` catalog entries `manifold`/`research` | Delete files/entries and update active docs/examples; repo-hygiene test. |
| Idle `profile-compose` team; stale research session dirs | live org team `profile-compose`; `.pi/manifold/sessions/research-1..8` | **Stage 0 team retirement:** zero active work/live, retire `pm-work`, `pm`, `profile-compose` in that order; profile-compose last. If live/shared pane remains, defer/report; never bypass. Research dirs are Stage F cleanup; retain history/audit. |

**Invariants that still forbid deletion:** retained `teams`/member history,
`teams_history`, `messages`, `assignments`, `assignment_phases`, `claims`,
`expectations`, `launches`, `provisioned_panes`, `creation_intents`,
`policy_rebinds`, `releases`, `coordinator_releases`, `org_operations`,
WAL/SHM and database rows are durable/append-only. The `profile-compose` team is
retired, not deleted; its history remains. No SQL reset, forced release, or Git
history rewrite.

**allow_multi_profile decision: keep and use.** Composition, `allow_multi_profile`/
`active_profiles`, `compose.ts`, `selected.ts`, load call sites and composition
tests stay; single-agent profiles are composed at activation to form the pool.
Cost: permanent merge/conflict/digest/rebind semantics and multiple profile sources; no deletion. Exact partition is an open lead decision.

## Review ledger (owner rule + CHALLENGE + pm-2)

| Finding | Resolution |
| --- | --- |
| Owner 1 | Single compose/scale/retireOwn model; old fields/ops deleted; lead full scope inside model. |
| Owner 2 | created_by NOT NULL, history backfill, fail-closed naming, no null path. |
| Owner 3 | Legacy journal refused CONFLICT; no optional parse. |
| Owner 4 | pm-managed.json rewritten same change; no byte-equivalence. |
| Owner 5 | §14 exact deletions. |
| Owner 6 | Absence/hygiene/migration/trigger tests. |
| Owner 7 | Invariants listed in §14. |
| allow_multi_profile | Keep/use composition to form the pool; profile partition open. |
| CHALLENGE 1-10 | Actor/default/converger; intent reservation; scale receipt/history/adoption; pane guard; human role fail-closed; trigger order; researcher profile; headroom compatibility; quota all paths; scale-add occupancy. |
| pm-2 6 | Topology validation is **NEW** at `src/storage/database.ts:213-217`; old `src/storage/database.ts:209-232` only template/member/profile/retire. |
| pm-2 7 | `immutable_intent_content` trigger for `proposed_by`; test/file list. |
| pm-2 8 | §13 marked lead-limits binding / template composition PROPOSED; open ledger below. |
| Lead 819 | `limits` block (20/1), caps 8/8/16/4/3, pool 25, bind/preflight reserve, atomicity, 20->24->40 ladder recorded in §6.1/§13. |
| Second review 1-8 | `expand.ts`/examples/shared/status/docs in file list + stage B; limitsDigest stale checks; exact attemptProjection; owner-mode compose refusal; adoption lease/CAS; stage-A trigger order; lead scope vs converger; all role profiles; §13 arithmetic. |
| pm-2 latest | Exactly two composed 6-member teams; 7 baseline + 10 launches = 17 steady, 3 headroom = 20, reserve 1 => 21 maximum; no 18th attempt or third team. |

## Decided vs open

**Decided (binding or required by this plan):** single compose/scale/retireOwn
model; no legacy fields/ops/files/shims; created_by NOT NULL/backfill; required
project `limits` 20/1; caps 8/8/16/4/3; pool 25; reserve only humanFacing;
atomic bind/compose ceiling; 20->24->40 only after live evidence + zero-work
rebind; no derived/per-profile/unbounded ceiling; no identity minting; pool
exhaustion distinct LIMIT; two-team walkthrough; composition retained/used; no
legacy compatibility. Lead scope is permission-only (not a converger exemption);
non-owner owner-mode compose is refused; scale-down adoption uses a lease/CAS;
every launched role has an approved profile; limitsDigest stale checks are
mandatory.

**Open:** elastic template slots; per-owner quota `2/8/6`; pane identity; W6 audit; batch resize; separate humanFacingRole migration; exact profile partition; future 24/40 requires live evidence + rebind; Stage F activation is gated, not open.
