# Slices 3a-3c - Team organization contract

Status: **owner-approved slice-3a contract; organization core implemented. Slice 3b
planner/coordinator and slice 3c launch-by-profile/reconcile are frozen and
implemented deterministically. No live Herdr launch has been executed.** This
refines docs/layer2-organization.md into an implementable slice-3a contract, the
way specs/communication.md froze slice 1. The owner approved the architecture
direction and the defaults below. Deterministic implementation evidence is
recorded in [acceptance.md](acceptance.md); a live Pi/NATS organization probe, live
Herdr launch verification and Occam integration remain pending. The 3c launcher is
deterministic and fake-launcher tested, not live-verified. Occam stays fully
deferred (Occam is unfinished); Manifold is agent-agnostic and must work with
any agent. Guided rules ship as Manifold-owned skills, not Occam profiles.

## Locked decisions (owner-approved defaults)

| ID | Decision |
| --- | --- |
| D8.1 | (Historical; runtime input superseded 2026-10-26) Blueprint was a separate `.pi/manifold/teams.json`, versioned + digested, next to the manifest. Current runtime uses the optional `teams` object in config.json or the active catalog profile; see [USAGE.md](../USAGE.md). |
| D8.2 | Assign-to-team auto-claims for the team lead (pipeline head); no separate accept step. |
| D8.3 | Claim kinds: `path` (canonical, ancestor/descendant conflicts) and `shared-resource` (named key: db-schema, generated-output, api-surface). |
| D8.4 | Retire requires zero active assignments; it is lead-proposed and owner-policy-gated per template. No silent auto-kill. |
| D8.5 | Scale is hybrid: declarative caps + idle/backlog signals; the lead decides, the system validates. |
| D8.6 | Template inheritance: native `extends` + deltas only, max depth 3, no weakening of bounds. No Occam dependency. |
| D8.7 | Schema v2 is additive; upgrade only when zero live attempts (same reconcile discipline as policy changes). |
| D8.8 | Limits: <=64 teams, <=16 members/team, <=64 active assignments/project, mesh rounds <=3, pages <=50. |
| D8.9 | Attempt recovery is an explicit operator command only: `/manifold release <agentId> [reason]` ends exactly one crashed agent's live attempt, writes an append-only `releases` audit row (agent, attempt, released_by=operator, request_id, reason, at) and is idempotent per attempt. It is not a tool or peer operation, never releases the currently bound agent, never expires other agents and never changes `maxActiveAttempts`; no heartbeat, lease or timer exists. |

## Blueprint schema (Zod v1, strict, fail-closed)

```
Blueprint {
  version: 1,
  templates: {
    <Id>: {
      extends?: <Id>,                    // deltas only, max depth 3, cannot weaken
      memberSlots: [{ role: Id, count?: 1..16, profile?: string }],   // agent-agnostic hint
      topology: Topology,
      bounds: { minMembers: 1..16, maxMembers: 1..16, maxConcurrentAssignments: 1..16 },
      acceptedTaskKinds: [Id],           // non-empty for dispatchable templates
      retirePolicy: { mode: 'owner' | 'idle', idleAfterMs?: 60000..MAX }
    }
  },
  taskKinds: { <Id>: { template: Id, plannerHint?: string } },
  caps: {
    maxTeams: 1..64,                     // default 64; proposed/forming/active/draining only, never retired/archived history
    maxMembersPerTeam: 1..16,            // default 16
    maxActiveAssignments: 1..64,         // default 64
    maxClaimsPerAssignment: 1..8,        // default 8
    meshMaxRounds: 1..3                  // default 3
  },
  permissions: {
    <role>: {
      mayAssign: boolean, mayDispatch: boolean,
      mayCreateTeam: [Id],               // allowed templates
      mayScaleTeam: boolean, mayRetireTeam: boolean, mayProposeTemplate: boolean
    }
  }
}

Topology = {
  mode: 'sequential' | 'mesh' | 'hub' | 'relay',
  phases?: { <taskPhase>: Topology },    // mixed: per-phase override
  rounds?: 1..3,                         // mesh cap
  convergerRole?: Id                     // required for mesh/hub closure
}
```

Unknown fields reject; blueprint <=128 KiB; symlinked/unsafe paths reject (same
rules as the manifest). The blueprint digest is stored with schema v2; every org
mutation validates against it (same discipline as the policy digest).

## Storage v2 (additive migration, no silent reset)

New tables (SQLite STRICT, WAL/FULL, foreign keys):

```
teams(id, template, name, topology_json, state, blueprint_digest,
      created_at, drained_at, retired_at, archived_at)
team_members(team, agent, role, profile, joined_at, left_at)
teams_history(team, seq, event, actor, request_id PK, digest, at)   // append-only
tasks(id, feature, kind, deps_json, state, created_at)              // planner output
assignments(id, parent, task, feature_revision, assigner, assignee,
            team, goal, exclusions, acceptance, state, created_at, updated_at)
assignment_phases(assignment, phase, actor, request_id PK, digest, at)
claims(id, assignment, kind, scope, acquired_at, released_at)
creation_intents(id, team, template, members_json, proposed_by,
                 state, reconciled_outcome)
```

- `metadata` gains a `blueprint` digest column; checkMetadata compares both digests.
- Upgrade requires zero live attempts; any other path fails closed.
- Triggers keep task/assignment content and history append-only.
- Reuse slice-1 messages/operations/attempts unchanged; topology guards live in
  the org ops, the message transport still carries bodies.

## Operations (strict, discriminated, idempotent)

| op | Fields | Permission | Effect |
| --- | --- | --- | --- |
| org.status | - | bound | project + blueprint digest + team/task/assignment counts |
| org.teams.config | - | bound | blueprint summary (templates, caps); no scope field |
| org.teams | after?, limit | bound | paged teams with state + member count |
| org.tasks / org.assignments | after?, limit | bound | paged tasks (unscoped); assignment reads scoped to assigner/assignee (owner sees all) and only assignments accept scope self\|project; exact IDs/current state/derived nextAction, no mutation or authority grant |
| team.compose | requestId, template, size?, topology?, name?, reason, launch? | compose(template) | the only creation path: members allocated from the declared pool, converger slot filled from the pool, size within template capacity |
| team.scale | requestId, team, add/remove member, reason | mayScaleTeam | within caps; remove only when member has no active assignment |
| team.drain | requestId, team | mayRetireTeam | active -> draining; no new assignments |
| team.retire | requestId, team | mayRetireTeam + retirePolicy | draining -> retired only with zero active assignments |
| task.create | requestId, feature, kind, deps?, body | mayDispatch | planner records an unassigned task; `org.tasks` exposes the active assignment's `assignee` |
| task.deps | requestId, task, deps | mayDispatch | update dependency edges |
| assign | requestId, task, team, assignee?, goal, exclusions, acceptance | mayAssign | atomic: assignment + claim acquisition + lead auto-claim; accepts a dependency-pending task as a waiting pre-assignment |
| report | requestId, assignment, evidence | assignee (or topology holder) | assigned -> reported |
| finalize | requestId, assignment, decision | assigner | reported -> finalized (accept; rationale omitted) or rework (rationale required); completion_sent -> completed on accept |
| complete | requestId, assignment, evidence | assignee | finalized -> completion_sent -> completed after assigner ack |
| fail | requestId, assignment, reason | accountable actor | failed/cancelled branch; claims release only at safe boundary |

All mutations: actor-scoped requestId + canonical digest; identical replay returns
the original result; changed input rejects. Reads never acknowledge or mutate.

## Topology guards (exact predicates)

- sequential: only the current holder may `report`; each report creates the next
  member's slot; non-holder reports are DENIED.
- mesh: each round of team messages increments `rounds`; beyond `rounds` cap the
  phase closes only via the `convergerRole` decision record; non-converger closure
  is DENIED.
- hub: workers may send only to the hub; hub aggregation ops are exclusive to
  the hub role; its converger must have mayAssign and only it may assign to the team.
- relay: successor sends must carry the predecessor correlation (as in the
  benchmark chains); broken chains reject at the phase op.
- mixed: `phases` overrides apply per assignment phase; the guard always uses the
  topology of the current phase.

## Phase machine and replay

```
assigned -> reported -> finalized -> completion_sent -> completed
               |              |-> failed (retained reason + effects)
               |-> cancelled (retained reason)
```

- One unfinished incoming execution assignment per worker; control mail independent.
- Every phase transition is an assignment_phases row keyed by (actor, requestId).
- Exact replay is idempotent; stale phase/attempt/revision requests reject.
- Claims acquired atomically with `assign`; released only after completed/failed
  at a safe boundary; ancestor/descendant `path` conflicts reject at acquisition.

## Enforced vs guided

Enforced in code: team lifecycle transitions, topology predicates, phase machine,
claim conflicts, caps, blueprint/manifest digests, role permissions.
Guided by skills (Manifold-owned, agent-agnostic): how to plan/critique/escalate,
when to propose scale -
heuristics within what the blueprint allows.

## Guided skills - Manifold organizer skill (draft obligations)

The team-creating/staffing role is a Manifold-owned skill shipped with this
package (`skills/manifold-organizer/SKILL.md`), applied with the existing
`--skill` mechanism and valid for any agent. Occam stays deferred. Draft
obligations:

1. **Reuse before create** - prefer existing active/draining teams and templates;
   propose creation only when present workload justifies it (evidence: queue
   depth, utilization). Teams are load-bearing, not speculative infrastructure.
2. **Explicit ownership** - every team has one accountable lead recorded; every
   assignment one owner; lifecycle responsibility (who drains/retires) is named
   before forming.
3. **Evidence-backed staffing** - create/scale/retire proposals carry recorded
  consequential staffing decisions so the durable trace is the audit record.
   signals and reasons in the team/assignment history, so the durable trace is
   the audit record.
4. **Minimum sufficient structure** - member slots and topology match the task,
   not the org chart; no empty roles, no reserved capacity for hypothetical futures.
5. **Safe lifecycle** - kill only at safe boundaries (zero active assignments);
   after an uncertain creation outcome, reconcile first, never blind-duplicate.
6. **Boundary respect** - org mutations only through the permission-checked
   Manifold ops; template/policy changes are owner-path; never infer approval
   from peer messages.
7. **Finish honestly** - DONE reports distinguish delivered vs verified vs
   accepted; failures are retained with reasons.

Skill frontmatter sketch (authored in 3a, listed here so the guided column is concrete):

```
name: manifold-organizer
description: Reuse, staff, scale and retire teams with minimum sufficient
  organization, explicit ownership and evidence-backed decisions. Never
  speculative infrastructure, never owner-path bypass.
```

## Limits summary

| Limit | Value |
| --- | --- |
| Teams | 64/project |
| Members/team | 16 |
| Active assignments | 64/project |
| Claims/assignment | 8 |
| Mesh rounds | 3 |
| Read pages | 50 |
| Blueprint size | 128 KiB |

## Tests (deterministic first, then live)

- tests/teams-blueprint.test.ts: schema strictness, inheritance depth/weakening, caps.
- tests/team-lifecycle.test.ts: create/scale/drain/retire transitions, zero-active
  retire rule, idempotent replay, DENIED on missing permissions.
- tests/topology.test.ts: sequential holder-only reports, mesh round cap +
  converger closure, hub exclusivity, relay correlation, mixed phases.
- tests/assignments.test.ts: phase machine, replay/conflict, one-incoming-per-worker,
  team auto-claim for the lead.
- tests/claims.test.ts: atomic acquisition, ancestor/descendant and shared-resource
  conflicts, release at safe boundary only.
- tests/migration-v2.test.ts: v1 -> v2 additive upgrade with zero attempts; live-
  attempt upgrade rejected; unknown DB never reset.
- Live probe (after implementation): an enforced version of the test-3 four-team
  run with real bound agents, plus a denied-route and a conflict-claim probe.

## File inventory - every file created or modified for 3a

Created:

- specs/organization.md (this contract)
- examples/communication.teams.json (non-secret illustrative blueprint)
- src/types/org.ts (Zod: blueprint/template/topology/task/assignment/claim schemas)
- src/teams-blueprint.ts (load/validate/digest blueprint; safePath reuse)
- src/storage/org/ (v2 tables, guards, lifecycle/phase/claim transitions; see specs/structure.md)
- src/teams.ts (topology state machines used by org storage guards)
- src/coordination.ts (dispatch matching, scaling proposals, reconcile boundary)
- tests/teams-blueprint.test.ts
- tests/team-lifecycle.test.ts
- tests/topology.test.ts
- tests/assignments.test.ts
- tests/claims.test.ts
- tests/migration-v2.test.ts
- skills/manifold-organizer/SKILL.md

Modified:

- src/storage/schema.ts (SCHEMA_VERSION 2 additive DDL + metadata blueprint column)
- src/storage/store.ts (execute dispatch for new ops; blueprint digest checks)
- src/types/protocol.ts (new op variants + result schemas in the discriminated union)
- src/policy.ts (blueprint path helpers; unchanged manifest semantics)
- src/extension.ts (register new ops; org read commands in the inspector surface)
- src/inspector.ts (teams/tasks views; no new polling)
- skills/manifold/SKILL.md (pointer to the organizer skill for staffing roles)
- scripts/check.ts (no functional change expected; verify 700-line rule covers new files)
- package.json / package-lock.json (no new dependencies expected)
- specs/README.md (D8 status update)
- specs/structure.md (new module layout)
- specs/acceptance.md (3a acceptance entries with commands/results)
- README.md (blueprint usage + status)

Runtime material (adopter-owned): config.json and editable clone profiles; ignored
state DB/history. No other configuration file is read.

## Slice 3b - planner and coordinator (frozen)

Status: **owner-authorized 3b contract; deterministic implementation complete.**
This section adds the planner and coordinator on top of the 3a organization core.
It does not authorize 3c: proposals are logical records only; no pane, process,
model or Herdr launch happens in 3b.

### Resolved 3a/3b conflict: draining teams

3a says a draining team accepts no new work. 3b therefore inspects both active and
draining teams when matching a task kind, but only an **active** team with capacity
is reusable for dispatch. A matching draining team is retained as evidence and is
never given a new assignment. When no active team can accept the work, the
coordinator proposes a creation intent instead of weakening the drain boundary.

### Task graph and states

`feature.plan` is the planner operation. It writes the whole graph atomically; any
bad kind, duplicate ref, unknown dependency or cycle rolls the transaction back.

| State | Meaning |
| --- | --- |
| `pending` | at least one dependency is not `done` |
| `ready` | every dependency is `done`; eligible for dispatch |
| `assigned` | an assignment exists |
| `done` | the assigner accepted completion |
| `failed` | an assignment failed; dependents stay pending |
| `cancelled` | an assignment was cancelled; dependents stay pending |

Completion promotes every pending task whose dependencies are all `done` to
`ready` in the same transaction. A failed or cancelled dependency blocks its
dependents until the planner changes dependencies or the owner resolves the work.
Dependencies are frozen after assignment, including a pre-assignment: `assign` accepts a pending task with no failed/cancelled dependency, freezes it, reports `waiting:true`/`nextAction:"wait"` until deps finish, and promotion wakes it with a control notice; `report` is refused while waiting.

### New operations (strict, discriminated, idempotent)

| op | Exact fields | Permission | Effect |
| --- | --- | --- | --- |
| `feature.plan` | `requestId, feature, tasks[{ref, kind, deps?, body}]` | `mayDispatch` | atomically creates 1..64 tasks; refs are local, unique and not existing task IDs; deps may use local refs or existing task IDs |
| `org.ready` | `after?, limit` | bound | read-only page of dispatchable `state='ready'` tasks, each with its resolved `template`; blocked pending tasks are visible via `org.tasks.blockedBy` and excluded here; `status.readyTasks` counts only these ready tasks |
| `dispatch` | `requestId, task, goal, acceptance, exclusions?, claims?, assignee?, parent?` | `mayDispatch` + `mayAssign`; plus `mayCreateTeam(template)` whenever the result is a creation proposal (including reuse) | selects one active matching team and creates the assignment + claims atomically, or records one creation intent |
| `team.propose` | `requestId, template, members, reason` | `mayCreateTeam(template)` | creates a `proposed` logical team plus a creation intent; no members are activated and nothing is launched |
| `team.propose-change` | `requestId, team, action: scale\|drain\|retire, evidence` | `mayScaleTeam` for scale; `mayRetireTeam` for drain/retire | appends evidence to team history and returns a proposal; team state is unchanged |

All mutations use the actor-scoped `requestId` plus canonical digest. Exact replay
returns the original receipt; changed input rejects with `CONFLICT`. Reads never
acknowledge, promote, propose or mutate.

### Coordinator selection and claims

`dispatch` requires a `ready` task whose dependencies are all `done`. It resolves
`blueprint.taskKinds[kind].template`, then considers active and draining teams of
that template that accept the kind. Deterministic selection is: active teams with
capacity first, least active assignments, then team ID. Draining matches are
recorded in the creation-intent evidence and are not assignable.

- With no `assignee`, the coordinator chooses the first free active member of the
  selected team (lead/pipeline head first by team order).
- With an explicit `assignee`, that agent must be free and an active member of a
  matching team; otherwise the request is `DENIED` and nothing is written.
- No reusable active team means one creation intent for the template. An existing
  proposed intent for the same template is reused rather than duplicated.
  A creation proposal (new or reused) requires `mayCreateTeam(template)`; creating a
  new one also requires enough unoccupied manifest agents to fill the template minimum.
- Claims are canonicalized and conflict-checked inside the same transaction as
  the assignment. A conflict leaves the task `ready` and creates no assignment.
- Existing 3a limits continue: one unfinished incoming assignment per worker,
  team/active-assignment caps, at most 8 claims, and no owner-path inference.

### Scale and retire proposals

`team.propose-change` never scales, drains or retires. It validates the current
state (`scale` only active and below member cap; `drain` only active; `retire` only
draining), records the evidence in `teams_history` (`scale_proposed`,
`drain_proposed`, `retire_proposed`) and returns:

```
proposal {
  kind: 'creation' | 'scale' | 'drain' | 'retire',
  team: Id | null, template: Id, evidence: string,
  members: [{ agent, role, profile? }],
  signal: { readyTasks, activeAssignments, teamActiveAssignments, teamMembers },
  createdAt
}
```

The signal is observational; it is evidence, not an automatic decision. Scale and
retire execution remains explicit 3a operations. 3c only executes an
owner-approved launch; it does not decide scale or retire. Peer text cannot
propose, approve or execute any of them.

### 3b limits

| Limit | Value |
| --- | --- |
| Tasks per `feature.plan` | 64 |
| Dependencies per task | 64 |
| Claims per dispatch/assignment | 8 (blueprint cap) |
| Dispatch tasks per call | 1 |
| Ready/task/team pages | 50 |
| Proposal evidence | 8192 characters |
| Creation intents per template while proposed | 1 reused |
| Existing 3a blueprint caps | teams 64, members/team 16, active assignments 64 |

`feature.plan` does not add a new schema version or dependency. `team.propose`
reuses the existing `teams` + `creation_intents` tables with state `proposed`;
`team.propose-change` reuses append-only `teams_history`. All 3b records carry the
current blueprint digest and fail closed after any unreconciled blueprint change.

### 3b enforcement versus guidance

Enforced in code: planner graph atomicity, dependency readiness/promotion, kind to
template matching, active-team reuse, draining exclusion, creation-intent reuse,
claim atomicity, permissions and all 3a caps. Guided by the Manifold organizer
skill: when to plan, when to propose scale, how to choose evidence and how to
escalate - within the policy the coordinator cannot exceed.

### 3b deterministic tests

`tests/coordination-3b.test.ts` covers task-graph planning and replay, dependency
promotion, ready-page reads, active-team reuse, explicit assignee selection,
atomic claim conflicts, creation-intent reuse, draining exclusion, scale/retire
evidence proposals, planner/dispatch permission denials, cycle rollback and the
64-task/50-page limits. Live Pi/NATS organization traffic and live 3c launch
verification remain unproven and are not implied.

## Slice 3c - creation execution and reconcile (frozen)

Status: **owner-authorized 3c contract; deterministic implementation complete.**
No live Herdr launch was executed during implementation. The default launcher is
implemented but was not run against a real pane; tests inject a fake launcher.

### Owner-approved launch profiles only

`launchProfiles` is an optional owner-authored map in the blueprint. Profiles are
never accepted from peer messages, operations or assignment text. The blueprint
digest protects them; changing a profile fails closed like any other blueprint
change until the project reconciles. The strict profile fields are:

| Field | Rule |
| --- | --- |
| `kind` | `pi` in this slice; Herdr selects the agent binary from the kind |
| `executable` | approved binary identity; must be a non-whitespace path ending in `pi` |
| `model` | non-secret model identifier, supplied as `--model` |
| `cwd` | absolute path inside the canonical project root; the target pane must report the same cwd |
| `arguments` | at most 32 native Pi arguments; no credential markers, no environment assignments and never `--manifold-agent`, `--manifold-root` or `--session-dir` (identity is supplied by Manifold) |
| `pane` | existing free Herdr pane id such as `w9:p2`; the launcher refuses an occupied pane and each concurrent launch needs its own pane |
| `timeoutMs` | 3000..300000, default 30000 |

The launcher command is:

```
herdr agent start <name> --kind pi --pane <pane> --timeout <ms> -- \
  --model <model> --manifold-agent <agentId> --manifold-root <root> \
  --session-dir <root>/.pi/manifold/sessions/<agentId> ...arguments
```

Every launched Pi binds the agent identity, canonical project root and a per-agent
directory under `.pi/manifold/sessions/`; adopting projects must ignore that
directory. Profile arguments follow those flags and can never override them (D8.24).

`executable` is the owner-approved binary identity and is schema-checked against
`pi`; it is not forwarded as a separate process argument because Herdr resolves
the binary from `kind`. `cwd` is checked against `herdr pane get` before start.
Credential-bearing URLs, tokens, secrets, passwords, API keys, credential files
and environment assignments are rejected. The default launcher detaches Herdr
and is observed by the launch pump; see [launch-liveness.md](launch-liveness.md). It never retries a launch.

### Creation intent and launch state machines

```
creation_intents.state:
  proposed -> launch_requested -> reconciled (reconciled_outcome = success | failed)

launches.state:
  requested -> launching -> launched
      \-> failed     (inferred before spawn; definite after spawn/provisioning/operator)
  launching -> uncertain -> failed (inferred; exact success reconcile may repair)
```

A launch row additionally records the intent, team, agent, purpose
(`create`/`scale`), profile, deterministic Herdr name, pane, timestamps, observed
name/pane, detail and `failure_source`. Launch content is append-only; never deleted.
A `team.propose` intent starts `proposed`; a `team.create`/`team.scale` launch
starts at `launch_requested` because the team/member already exists. Both converge
on `reconciled` through the same launch rows.

- `team.create` and `team.scale` add `launch?: boolean` (default false). With
  `launch: true`, every target member that is not already bound must carry a
  `profile` naming an owner-approved profile. Bound members are skipped and do
  not consume a profile. Without `launch`, behavior is unchanged and no launcher
  is called.
- A `team.launch` or `team.create`/`scale` operation durably inserts
  `requested` rows before any external effect. Execution marks one row
  `launching`; an injected launcher may settle it immediately, while the real
  detached launcher leaves it for the pump's exact name/pane observation. A
  crash after `launching` is recovered, not a licence to retry.
- `uncertain` or `launching` rows block any new launch for that intent with
  `CONFLICT`. The owner must reconcile the original intent first. A definite
  `failed` launch ends the intent as failed and is not retried under the same
  intent.
- On successful reconciliation of all rows, the intent becomes `reconciled`
  with outcome `success`; a proposed/forming team becomes `active`. A team
  created by `team.create` is already active and stays active; launch success is
  about member binding, not team lifecycle.
- Reconcile ends the creation intent, not the observed Herdr session. Killing or
  releasing a launched session is outside 3c.

### New operations and reads

| op | Exact fields | Permission | Effect |
| --- | --- | --- | --- |
| `team.create` | existing fields plus `launch?` | `mayCreateTeam(template)` | with launch, records launch rows for unbound members with profiles |
| `team.scale` | existing fields plus `launch?` | `mayScaleTeam` | with launch and `add`, records a scale launch intent; launch on `remove` rejects |
| `team.launch` | `requestId, intent` | `mayCreateTeam(template)` for create intents; `mayScaleTeam` for scale intents | resumes a proposed/launch-requested intent, inserts proposed-team members, and executes `requested` rows |
| `team.reconcile` | `requestId, intent, outcome: success\|failed, observedName?, observedPane?, agent?, evidence?` | owner/operator only | maps an observed identity to exactly one launch row and ends the intent; `failed` requires `agent` when the intent has multiple rows |
| `org.launches` | `after?, limit, intent?` | bound | read-only page of launch rows |

Mutation results may carry `intent` and `launches`. Exact replay returns the
stored receipt; changed input conflicts. Replaying a launch operation resumes
only rows that are still `requested` and never duplicates `launching`,
`uncertain`, `launched` or `failed` rows. Reads never mutate. The operator command
`/manifold reconcile <json>` invokes the same owner-only `team.reconcile` path.

### Limits, caps and drain

- At most 64 launch profiles and 16 members/launch intent (existing member cap).
- At most 32 arguments per profile, 300000 ms timeout, 50-row launch pages.
- Existing team caps, member caps, active-assignment caps and claim caps remain.
- `team.scale` still requires an active team and respects template/caps.
- `team.retire` requires draining state, zero active assignments and zero
  `requested`/`launching`/`uncertain` launch rows. Drain itself does not launch
  new work, and `team.launch` refuses a draining/retired team; existing pending
  rows must be reconciled or ended first.
- No new dependencies, no schema version bump; `launches` is an additive v2
  table created by the existing schema preparation path.

### Launcher boundary

`src/herdr.ts` owns the owner-profile validation, pure command construction and
the default Herdr launcher. `src/storage/launch.ts` persists and reconciles
launches behind an injected `Launcher` interface; it imports no Herdr runtime.
The extension injects `createHerdrLauncher()`. Deterministic tests inject a fake
and never spawn a real session. A missing launcher fails closed as a definite
launch failure without side effects.

### 3c deterministic tests

`tests/creation-3c.test.ts` covers successful create/scale launches through a
fake, launch-profile strictness and cwd containment, command construction,
missing-profile failure, uncertain-launch duplication blocking, owner-only
reconcile with observed identity, definite-failure termination, proposed 3b
intent launch/member insertion, and pending-launch retirement blocking.

## Slice 3d - proactive watchdog (frozen)

Status: **owner-authorized 3d contract; deterministic implementation complete.**
Tests use an injected clock and fake notification callback; no real timer or model
turn is used in the deterministic suite.

Purpose: make waiting on a phase transition a durable, enforced fact so the
waiting agent is always woken - on fulfillment or overdue - by the system,
never by model discipline alone. A lead that dispatched work and is waiting is
therefore always told when the phase lands or when it is overdue, and then asks
its team; the human is out of that loop.

Resolved decisions (recorded in specs/README.md as D8.16-D8.19):

- D8.16 expectations are auto-derived from the phase machine: assign -> assigner
  awaits reported; report -> assignee awaits finalized; finalize -> assigner awaits
  completion_sent; complete -> assignee awaits completed; the closing finalize
  accept fulfills completed. No separate expect op.
- D8.17 a watchdog pump (sibling of the notification pump) ticks each second over
  SQLite only, no model turns; it wakes the expectation owner once when the
  awaited phase lands and once when the deadline passes (escalated). Escalation
  is owner-only by default.
- D8.18 deadlines are blueprint-level per-phase defaults (reported, finalized,
  completion_sent), overridable per assignment with an optional bounded
  deadlineMs at assign.
- D8.19 no role gate: any binding holding an open expectation as owner gets
  watchdog attention. Timeouts are nudges, never authority - no cancel, no
  reassign, no auto-ask.

Schema additions (additive, v2):

```
expectations(id, owner, assignment, awaited_phase, deadline,
             state waiting|fulfilled|escalated, created_at, resolved_at)
unique active expectation per (assignment, awaited_phase, owner)
```

Behavior:

- assign creates expectation(owner=assigner, awaited_phase=reported, deadline=
  now + policy or the bounded assign override).
- report fulfills reported and creates expectation(owner=assignee,
  awaited_phase=finalized).
- finalize fulfills finalized and creates expectation(owner=assigner,
  awaited_phase=completion_sent).
- complete fulfills completion_sent and creates expectation(owner=assignee,
  awaited_phase=completed). The closing finalize accept fulfills completed.
- the awaited phase landing marks it fulfilled; the watchdog wakes the owner once.
- the deadline passing while still waiting marks it escalated; the watchdog wakes
  the owner once with facts and leaves it until the phase resolves.
- a failed/cancelled assignment closes all its open expectations. The final
  `completed` expectation uses the completion_sent deadline because it is the
  closing acknowledgement.

Safety: a deadline or quiet pane is not proof of failure; the watchdog never
mutates assignments or claims and never speaks for the lead. Coalescing matches
the inbox pump (one outstanding notice per expectation state).

Module and tests: src/watchdog.ts (pump + transitions), src/storage/expectations.ts
(durable expectation transitions), storage/org/blueprint/extension wiring,
activated on session_start and stopped on shutdown; tests/watchdog.test.ts with
a fake clock proving fulfillment wakes once, overdue escalates once, a phase
transition closes the expectation, deadline override is honored, no role gate is
required, coalesced notices, failure closure, and a timeout never auto-mutates
state.

## Slice 3e - pane provisioning (frozen, deterministic + bounded live passed)

Status: **owner-authorized; bounded live launch passed.** `small-squad` provisioned
five panes in exact 2x2/1-pane pages and started five agents (3g).

Purpose: a launch provisions its own pane and tab so a lead can organize its own
teams without any pre-created panes. The owner no longer pins panes in the
blueprint; the launcher creates them under the approved profile.

Decisions (specs/README.md D8.20-D8.23):

- D8.20 launch profiles carry a layout hint (a tab label or new tab), not a
  hard-coded pane. The launcher provisions a free pane through an injectable
  PaneProvider.
- D8.21 each tab holds at most a 2x2 grid (4 equal panes); A splits right, A
  down, then the right pane down. A fifth member starts `team-<name>-2-of-N`;
  page series use `team-<name>-<x>-of-<y>` and scale relabels existing pages.
- D8.22 team names are meaningful and unique; agent working names are
  `team-<teamName>-<agentId>` within Herdr's 32-character lowercase limit, leads
  `lead-<agentId>`; lead tabs use lead-1 and lead-2 when more than one exists.
- D8.23 the provider creates tabs and panes through the Herdr CLI in the
  extension runtime, records the created pane in the launch row (append-only),
  and fails closed on provisioning failure (a definite pre-effect failure, no
  retry).

Schema: LaunchProfile gains optional tab (label) and newTab (boolean); pane and
`team.create`/`team.propose` `name` are optional. The default tab label is
`team-<team name>`; a profile tab wins.

Behavior: team.create and team.scale with launch true provision one free pane
per unbound member, record the pane, then run herdr agent start with the
meaningful team-scoped name. Four members fill one exact 2x2 tab; further members
use x-of-y tabs. Lead launches use tab lead. The non-secret serversEnv value is
forwarded to the pane so launched Pi sessions can connect without credentials.

Implementation notes (frozen contract above unchanged):

- `src/panes.ts` owns the pure decision: reuse a free pane of the label series,
  split inside the four-pane cap, otherwise create the next label. `src/herdr.ts`
  owns the CLI adapter (`tab list/create`, `pane list/split`) and receives the
  profile cwd as a layout option.
- `PaneProvider.provide(teamId, label, options?)` returns `{ pane, tab }` for one
  free pane (the tab is needed by 3f termination); `options` carries the `newTab`
  hint, approved `cwd` and non-secret env; `renameTab` relabels an existing page.
  The default provider fails closed. Each provision is recorded append-only in
  `provisioned_panes(team, agent, pane, tab)`, the only set termination may close.
- Provisioning runs after the launch row is inserted and before `launching`: the
  created pane is written once to the launch row (append-only trigger) and the
  launcher receives the resolved pane. A provisioning failure is normalised to a
  definite pre-effect failure, so the intent ends failed and is never retried.
- Names: `team-<teamName>-<agentId>` (digest-suffixed only when over 32 chars),
  `lead-<agentId>` for a lead. Herdr requires 1-32 lowercase letters/digits/-/_
  starting with a letter, so ids are sanitized. Tabs default to `lead` for leads
  and `team-<teamName>` (or `-<x>-of-<y>`) otherwise; a profile `tab` wins.

Tests (tests/provision-3e.test.ts, fake PaneProvider and injected CLI runner):
2x2 split target, x-of-y pages, 4-to-5 scale relabel, meaningful names, env
forwarding, recorded pane, no double-provision, fail-closed, lead tab.

## Slice 3f - session termination (frozen, implemented deterministically)

Status: **owner-authorized 3f contract; deterministic implementation complete.** No
pane, tab or agent was closed or started live; tests inject a fake terminator.

Purpose: shrink must reclaim real terminal capacity. A plan-only retire left panes and
tabs open, so a lead could not re-staff within the 2x2 grid limit. Termination closes
exactly what Manifold created, never a pinned pane or another team's.

Decisions (specs/README.md D8.24-D8.27):

- D8.24 every launched Pi binds `--manifold-agent`, `--manifold-root` and `--session-dir`
  `<root>/.pi/manifold/sessions/<agentId>` from the launch intent and store root, never peer
  text; profile arguments cannot override them, and adopting projects must ignore that directory.
- D8.25 termination closes only panes and tabs recorded as Manifold-provisioned for
  that team. A pinned profile pane, an owner pane or another team's pane is never
  closed; a tab is closed only when no other team still has an open provisioned pane
  in it (leads share the `lead` tab).
- D8.26 termination is behind an injectable `SessionTerminator` (default
  `herdr pane close` then `herdr tab close`), recorded append-only in
  `provisioned_panes.closed_at/closed_by/close_request` (write-once), idempotent
  per request and on replay, and fail-closed: a missing or failing terminator ends
  the operation with the team still `draining` and nothing recorded as closed.
- D8.27 termination runs only at the safe release boundary: `team.retire` requires
  `draining`, zero active assignments and no `requested`/`launching`/`uncertain`
  launch rows. It plans panes/tabs and live attempts, closes them outside every
  write transaction, then revalidates (new/rebound attempts and shared panes refuse),
  tolerates self-ended attempts, marks the team `retired` and audits every planned
  attempt. No timer, heartbeat or automatic termination exists; drain closes nothing.

Storage (additive, v2, no schema version bump):

```
provisioned_panes(team, agent, pane, tab, created_at,
                  closed_at, closed_by, close_request, PRIMARY KEY(team,pane))
```

Triggers keep provisioned content immutable, closure fields write-once and rows
retained. `team.retire` plans in one transaction, closes externally outside every
write transaction, then marks `retired` and records closures in a second transaction;
an external failure records nothing and leaves the team draining.

Tests (tests/termination-3f.test.ts, fake terminator): closes only own panes and
tabs, pinned panes untouched, shared `lead` tab kept while another team owns it,
idempotent replay and write-once closure, refusal with an active assignment or a
new/rebound attempt, self-ended attempts audited honestly, shared panes refused,
and failing/missing terminators fail closed and stay retryable.

## Rollout after 3c

- 3b (implemented): planner/coordinator task queue + dispatch policy + evidence
  proposals.
- 3c (implemented deterministically): owner-profile Herdr launch, creation
  intent/launch state machines and owner reconciliation. Live launch verification
  remains pending.
- 3d (implemented deterministically): durable phase expectations, blueprint
  deadlines, one-second SQLite watchdog and coalesced owner attention.
- 3e (implemented deterministically): launch profiles carry a layout hint and the
  launch provisions its own pane and tab through an injectable provider; live
  provisioning remains pending. Optional generic profile references and any Occam or
  agent-framework dependency remain deferred.
- 3f (implemented deterministically): launches bind identity/root/session-dir and a
  retire closes only the panes/tabs Manifold provisioned, after the safe release
  boundary; live termination remains pending.
