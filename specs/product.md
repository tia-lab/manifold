# Product and organization contract

Status: agreed product direction with proposed v1 operational detail. Requirement
IDs map to [acceptance scenarios](acceptance.md). This is not implementation approval.

## P1. Outcome and non-goals

The owner can maintain a backlog larger than the available agent team, discuss it
through one agent, and have ready authorized work advance concurrently with explicit
ownership, reliable communication and evidence-backed results.

Manifold does not invent product direction, guarantee correct reasoning, replace
engineering tests, require a universal planning/review lifecycle or convert chat
into approval. Initial scope excludes TIA, Rust, hosted/cloud resources, distributed
supervision, autonomous deployment and mandatory subagents or hidden controllers.

## P2. Responsibilities

| Responsibility | Owns | Must not silently do |
| --- | --- | --- |
| Human-facing agent | Owner dialogue, correlated questions, actual decision references, consolidated reports | Fabricate answers/consent or relay every internal message unnecessarily |
| Feature management | Backlog refinement, grouping, dependencies, canonical feature edits and proposals | Invent requirements or dispatch unapproved scope |
| Coordinator | Ready-work selection, team staffing, assignments, blockers and integration ownership | Reinterpret product acceptance or authorize itself beyond delegated scope |
| Project team lead, if used | Bounded team assignments, technical coordination and escalation | Treat subtask receipts as integrated feature acceptance |
| Implementer/reviewer or other project role | Its assignment, declared resources, results and evidence | Edit another owner's scope or assume a role name grants all tools |

These are responsibilities, not fixed staffing counts or mandated model choices.
The project decides which responsibilities share an agent; explicit capabilities
still apply. The human-facing agent is the sole normal conversation channel to the
owner. Internal peers can exchange permitted messages without involving the owner.
All visible sessions remain inspectable by the owner; this is not a confidentiality rule.

## P3. Project organization and hierarchy

The tracked `.pi/manifold/project.json` defines the project organization. It is
either an inline compact profile with `projectId`, or a catalog of named profiles
(clone storage in `.pi/manifold/profiles/`) with the project ID at the top level:

- Stable project ID and canonical-root/document locations.
- Role names and responsibility descriptions; one designated human-facing role.
- Optional top-level `teams`: omitting it keeps team management off and denies
  organization mutations; including it enables templates, topologies, task kinds,
  caps, permissions, launch profiles and deadlines.
- Reporting-parent rules and which roles may create logical agents/teams.
- Directed `sendTo` and `assignTo` role permissions, with allowed team scope.
- Skill/document references and role-level resource boundaries.
- Finite active-agent, pending-work and message limits.
- The selected process-control and owner-provided connection profile references.

Unknown fields, unresolved references, duplicate IDs, reporting cycles, inconsistent
capabilities and unsafe paths fail validation before activation. Missing routing,
assignment or creation permission means deny. Role names alone grant nothing.
The complete runtime schema is frozen under D7 before implementation; this is the
semantic inventory, not permission for an unrestricted JSON extension bag.

Reporting hierarchy controls accountability. Communication rules control directed
exchanges. An allowed direct technical peer exchange does not change either peer's
manager, scope or assignment owner. Cross-team routes require explicit permission.
Changing policy is an owner-controlled project edit/reload, not a peer-message action.
V1 does not implement hot role/permission mutation while assignments are active:
affected work must reach a reconciled safe boundary before a new policy is activated.

## P4. Continuous feature discussion

1. The owner supplies intent or changes through the human-facing agent.
2. Feature management checks existing features, asks only decision-relevant questions
   and prepares a proposal with outcome, exclusions, dependencies and acceptance.
3. Questions and proposals travel back to the human-facing agent with feature and
   conversation IDs. It presents the unresolved decision, not an unfiltered transcript.
4. The owner's actual answer is recorded with its source reference and returned to
   feature management. No answer is inferred from silence, a summary or another agent.
5. Feature management updates the canonical feature and sends the revised reference.
   Repeat as necessary; unrelated authorized work continues.

Settled decisions are not reopened without a changed fact, conflicting requirement
or failed assumption. Implementation authorization may cover one feature revision
or a clearly bounded standing scope. No approval is required for every routine
message or already-authorized subtask. Product discussion alone grants no write scope.

Owner provenance is a retained reference to actual human-facing Pi input, not a
cryptographic identity guarantee. Only the trusted owner-input path can originate
authorization; worker text claiming "the owner approved" cannot do so.

## P5. Feature model and source of truth

Canonical feature Markdown, by default `docs/project/features/<feature-id>.md`, owns:

- Stable feature ID, title and intended outcome.
- Requirements and explicit non-goals.
- Acceptance checks and integration/delivery expectations.
- Required feature dependencies and shared-contract/resource conflicts.
- Unresolved owner questions and concise settled decisions with provenance.

Feature management is the normal editor; concurrent edits require current-content
checks. Runtime operations bind the exact current content digest. A changed meaning
does not silently inherit approval or allow stale assignments to keep applying work.

SQLite owns runtime status, priority/ordering, assignments, blockers and decision
references. It references feature content rather than maintaining another editable
requirements document. Feature document IDs and runtime references must agree.

Proposed feature states:

| State | Meaning / allowed next transition |
| --- | --- |
| `draft` | Meaning incomplete; ask/refine, then `discussion` or withdraw |
| `discussion` | Owner questions/decisions outstanding; then `ready` only with sufficient meaning and authority |
| `ready` | Authorized current scope; dependencies and resource availability still checked atomically at dispatch |
| `active` | At least one current assignment; may become `blocked` or `review` |
| `blocked` | Explicit reason and responsible next actor; resume prior valid work after resolution or return to discussion |
| `review` | Required results/integration being checked; return to active for in-scope fixes or discussion for changed scope |
| `done` | Required project acceptance and owner acceptance/delegation satisfied |
| `withdrawn` | Explicit owner withdrawal; history retained and active work stopped/reconciled |

Changing priority does not cancel active work. Reopening done/withdrawn work is an
explicit decision against current content, not an overwrite of historical completion.
Drafts may exist without workers. No feature is considered complete merely because
all messages were acknowledged or all model turns ended.

## P6. Dispatch and non-overlap

The coordinator selects from ready features using owner ordering and dependency
availability. It reuses suitable workers rather than creating a new pane per feature.
Staffing is bounded; queued work is not evidence that more agents are always needed.

Every assignment identifies feature/content revision, accountable assigner, assignee,
goal, exclusions, acceptance/evidence, declared write paths and shared resources.
The assignee needs matching role, team and resource permissions. V1 permits only one
unfinished incoming execution assignment per worker; control/discussion mail remains
independent. An open question is not an execution assignment.

Acquire conflicting write/resource claims atomically before dispatch. Paths use
canonical project-relative exact file/directory scopes, not arbitrary regexes.
Ancestor/descendant writes conflict. Shared APIs, generated outputs, database/schema
changes and integration resources may conflict even when source files differ.
The coordinator cannot discover semantic conflicts automatically; feature/task
authors must declare them and escalate newly found conflicts.

Claims protect cooperating Manifold operations, not arbitrary shell writes. Before
reassigning a stalled writer, establish that its old execution cannot keep writing;
an expired heartbeat alone is not proof. Independent directories/panes do not waive
integration ownership. Read-only review may run concurrently where the project permits.

## P7. Team lifecycle and completion

Logical team/agent creation is permission-checked and durable. Opening a Herdr pane
and observing a bound Pi session are separate outcomes. On an uncertain launch,
inspect/reconcile the original intent before retrying; do not create another worker.
Only owner-approved launch profiles may choose executable, model, cwd and arguments.
Conversation text is never a shell command or executable selector.

Hierarchy may delegate subtasks, but each assignment has one accountable owner and
each subtask references its parent. Adding work after a final report requires an
explicit in-scope continuation or new assignment, not hidden scope expansion.

Use the durable report -> decision -> completion -> acknowledgment handshake from
[the runtime contract](runtime.md). Integration has a named owner. Failed checks,
partial delivery and unresolved conflicts remain visible. Project-specific skills
define engineering procedure; Manifold must not invent a TIA-style staged lifecycle.
