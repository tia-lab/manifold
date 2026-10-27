# Layer 2 - Composable, evolving team organization (design draft)

Status: **design rationale; slices 3a-3f are implemented under the frozen
contracts in specs/organization.md. A bounded live `small-squad` launch verified
exact 2x2/x-of-y tabs, five named sessions, NATS publication and a full assignment
cycle; live termination and watchdog timing remain unverified.** The frozen
slice-1 contract (specs/communication.md) and the existing specs remain
authoritative where this design is broader than an agreed slice. Occam is referenced as the atom
layer; integration stays deferred (Occam is unfinished) - Manifold must work
with any agent, so guided rules ship as Manifold-owned skills.

## 1. North star

Compose agent atoms (any profile-bound agent; Occam deferred) into teams with declared interaction
topologies; let delegated leaders grow, shrink and dissolve those teams inside an
owner-controlled blueprint; make every organizational fact durable,
permission-checked and auditable. One human channel; the organization assembles,
works and disassembles itself.

## 2. Layering

| Layer | Owns | Today |
| --- | --- | --- |
| Atom (any agent) | the single-agent unit; Occam is one possible implementation, fully deferred | separate repo; no dependency |
| **Organization (this doc)** | teams, topology, assignments, claims, lifecycle | **design only** |
| Transport (slice 1) | durable async messages, routing, bindings, attention | implemented and verified |

Transport stays the substrate. Layer 2 adds organizational state and guards on top;
it does not re-implement messaging.

## 3. Two configuration authorities

**Blueprint** - owner-controlled, versioned, slow-changing, fail-closed: roles,
team templates (with inheritance), allowed topologies, task kinds, dispatch rules,
caps (agents/teams/claims), and org-mutation permissions. Agents cannot edit it.
Changes activate only after a reconcile boundary (no hot policy swap while teams
are live). This fixes the slice-1 policy-change rejection by making it a designed
protocol instead of an accident.

**Runtime org state** - leader-managed, fast-changing, SQLite-authoritative: live
teams, memberships, assignments, claims, task queue, scale events. Every mutation
validates against the current blueprint digest (same discipline as the existing
policy digest check).

This split is what makes evolution safe: leaders are **delegated, not sovereign** -
they choose *within* policy; the system enforces the policy.

## 4. Team as a first-class value

```
TeamConfig = {
  id, templateRef (extends-style inheritance), name,
  members: [{ agentId, role, profileRef, resourceBounds { maxConcurrent, writeScopes } }],
  topology: { mode, perMember overrides, rounds bound, phase gates },
  bounds: { minMembers, maxMembers, maxConcurrentAssignments },
  acceptedTaskKinds: [...],
  lifecycle: state machine below
}
```

Lifecycle (append-only, permission-checked, idempotent transitions):

```
proposed -> forming -> active -> draining -> retired -> archived
```

- **proposed**: a leader/coordinator records a creation intent (template, members, reason).
- **forming**: bindings requested; success/failure reconciled like slice-1 launches
  (uncertain outcome blocks blind duplication).
- **active**: accepts assignments.
- **draining**: no new work; in-flight assignments finish at safe boundaries.
- **retired**: bindings released; claims released; team no longer staffable.
- **archived**: history retained forever; team identities never reused.

Kill = explicit, evidence-backed transition; **never deletion.** Retired teams keep
full accountability history (who did what, under which team).

## 5. Topology - the declared "kind of communication"

Topologies are **guards on assignment progression**, not just prompts. Messages
remain the transport; the store refuses transitions that violate the declared shape.

- **sequential** (pipeline): one active handoff at a time; only the current holder
  may advance the work to the next member; a successor slot is created per handoff.
- **conversational** (mesh): bounded N-way exchange; a rounds counter in team
  state with a config cap; a designated converger (or the round cap) closes the
  phase with a decision record.
- **hub**: leader fans out, workers report only to the hub, the hub aggregates;
  aggregation is exclusive to the hub role.
- **relay**: ordered pass-along with correlation chaining (the proven benchmark pattern).
- **mixed**: topology per phase of a task-kind template (e.g. quant mesh phase,
  then engineering sequential phase).

Enforcement examples: in sequential mode a member other than the current holder
marking the task done is denied; in mesh mode a round beyond the cap requires a
converger decision, otherwise the phase fails to close - visibly, never silently.

## 6. Assignments, claims, task lifecycle

Concretizes R6/P6 on the new substrate. Records are SQLite v2 **additive** tables;
no silent reset; migration requires the same reconcile-all-attempts discipline as
policy changes.

- **teams / team_members** - the composed unit above.
- **tasks** - feature ref + kind + dependency edges (planner output).
- **assignments** - id, parent, task ref, feature revision digest, assigner,
  assignee, team, goal, exclusions, acceptance, state, phase timeline.
- **assignment_phases** - idempotent phase transitions (actor-scoped requestId +
  canonical digest); replay-safe like operation receipts.
- **claims** - assignment, kind (path / shared resource), canonical scope,
  acquired/released; atomic acquisition inside the assignment transaction;
  ancestor/descendant conflicts rejected; released only at a safe boundary.
- **creation_intents** - template + members + proposed_by + reconciled outcome.

Phase machine (from R6, now enforced):

```
assigned -> reported -> finalized -> completion_sent -> completed
plus failed / cancelled, each with retained reason and effect summary
```

Rules kept from the frozen contract: one unfinished incoming execution assignment
per worker (control mail independent); reads never acknowledge; every transition
idempotent. A team may be the assignee, but **one accountable owner** (team lead /
pipeline head) is always recorded - team work is hierarchical delegation, not
diffuse ownership.

## 7. Leaders, planner, coordinator

Blueprint grants org-mutation permissions per role: mayAssign, mayDispatch,
`mayAssign`, `mayDispatch`, `compose` (templates and allowed topologies),
`scale` (templates plus `own`/`all` scope) and `retireOwn` (`none`/`own`/`all`).
Ownership binds `own` scope to the team creator; there is no global boolean.

- **Planner**: decomposes a feature into a task graph (tasks table).
- **Coordinator**: picks ready authorized tasks from the SQLite-owned queue,
  matches task-kind -> team template, reuses active/draining teams, else proposes
  a creation intent; acquires claims atomically at dispatch.
- **Lead**: runs its team(s) through the declared topology; escalates blockers;
  proposes scale/retire with recorded reasons.

Every decision is recorded with actor, reason and blueprint digest - auditable and
replayable, never emergent-only.

## 8. Scaling loop

- Signals (observational): pending queue per task-kind, team utilization, wait time.
- Scale up: propose add member (from a pool of profile-matching agents) or a new
  team; validated against caps; creation intent -> owner-profile Herdr launch (3c).
- Scale down: idle and no claims -> drain -> retire -> release bindings at a safe
  boundary.
- Hard caps from the blueprint; every scaling event is a durable record with evidence.

## 9. Blueprint evolution

- Versioned; template inheritance (native extends + deltas; no Occam dependency).
- Changes require the reconcile boundary: drain affected teams -> reconcile ->
  activate the new digest.
- Template proposals may be delegated to leads, but approval remains an owner-path
  fact (never inferable from peer messages).

## 10. New operations (strict, discriminated, idempotent)

```
org.status / org.teams / org.teams.config / org.tasks
team.compose / team.scale / team.drain / team.retire
task.create / task.deps
assign / report / finalize / complete / fail
```

Claim state rides on assignment ops (acquire at assign, release at completion).
Reads are bounded pages with continuation cursors, like slice 1. Mutations carry
requestId + canonical digest; identical replay returns the original durable result;
conflicting input rejects.

## 11. Enforced vs guided

Enforced in code: routing, team lifecycle transitions, topology guards, the phase
machine, claim conflicts, caps, blueprint digests, and proactive expectation
deadlines/wake-ups (the watchdog guarantees a waiting lead is woken on
fulfillment or overdue).
Guided by skills (Manifold-owned, agent-agnostic): how to plan, critique, escalate, when to propose
scale - heuristics the model applies within what config allows.

## 12. Implementation shape (semantic modules)

- src/types/org.ts - Zod: team/template/topology/task/assignment/claim schemas.
- src/policy.ts extended or src/teams-blueprint.ts - templates, caps, permissions, digest.
- src/storage/org/ - v2 tables, guards, transitions, planner/dispatch/proposal ops.
- src/storage/launch.ts - creation-intent/launch persistence, injected launcher and reconcile.
- src/coordination.ts - readiness, team matching, scaling signals and proposals.
- src/herdr.ts - owner launch-profile validation, command construction and default launcher.
- src/storage/expectations.ts - phase expectations, deadlines and escalation reads.
- src/watchdog.ts - SQLite-only coalesced watchdog pump with injected clock.
- src/teams.ts - topology state machines.
- extension.ts gains the new ops and operator reconcile; the inspector gains
  teams/tasks/ready/launch views.
- tests: topology guard regression, phase replay, claim conflicts, lifecycle,
  launch profiles/uncertainty and fake launcher - narrow deterministic checks
  first, per the existing style.

## 13. Rollout slices

- **3a - org core, no spawning**: teams + topology guards + assignment/claim/phase
  ops; provable with the existing bound agents (an *enforced* version of the test-3 run).
- **3b (implemented)** - planner/coordinator: task queue, dispatch policy, scale proposals.
- **3c (implemented and bounded live verified)** - creation execution:
  owner-approved profiles -> Herdr launch/reconciliation; no automatic
  scale/retire decision; broader live behavior remains pending.
- **3d (implemented deterministically)** - proactive watchdog: durable phase
  expectations, bounded deadlines and coalesced owner attention; live timer
  verification pending.
- **3e (deferred indefinitely)** - optional generic profile references; no Occam dependency.

## 14. Open questions to iterate on

1. Blueprint file layout: extend the v1 manifest vs a separate blueprint document?
2. Team assignment semantics: assign-to-team auto-claims for the pipeline head/hub
   lead, or does the lead accept explicitly?
3. Claim kinds beyond paths (shared APIs, generated outputs, schema)?
4. Retire automation: owner-flagged per template, or auto after idle bounds?
5. Scale triggers: declarative thresholds, leader judgment within caps, or hybrid?
6. Team template inheritance depth and override rules?
