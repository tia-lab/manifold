# Asynchronous runtime and communication contract

Status: proposed v1 technical contract. D3-D7 in the [decision register](README.md)
must be resolved for affected implementation. The product scope is defined in
[product.md](product.md). The authorized first slice is frozen in
[communication.md](communication.md); later operations remain proposed.

## R1. Execution and identity

One TypeScript extension instance runs in each participating Pi session. All local
instances of one project use one canonical SQLite database and validated manifest
revision. Importing/discovering the package performs no network/process startup.

Stable opaque IDs identify project, team, logical agent, feature, conversation,
message, assignment and creation request. A new execution attempt has its own ID,
separate from logical agent, PID, Herdr pane and Pi session ID. IDs are not credentials.
The runtime persists their mapping; no inference from display names or reused PIDs.

One live attempt owns a logical agent's receiver/execution binding. Concurrent
binding is rejected. Session fork/switch/reload must explicitly release/rebind;
it must not accidentally become a second live copy of the same agent. Recover an
uncertain old attempt before activating a replacement with write authority.

## R2. Minimal authoritative records

| Record                 | Required meaning                                                                                     |
| ---------------------- | ---------------------------------------------------------------------------------------------------- |
| Project/policy binding | Stable ID, canonical root, validated manifest digest and schema version                              |
| Team/agent             | Stable identity, role/team, reporting parent and permitted creation provenance                       |
| Attempt                | Logical agent, Pi session/pane mapping, current binding and observed lifecycle                       |
| Message                | Stable ID, project/conversation, sender/recipient, body/kind, correlation, assigned sequence         |
| Operation receipt      | Actor-scoped request ID, canonical request digest, accepted result                                   |
| Notification intent    | Message/recipient reference, publication attempts/outcome; recoverable after commit                  |
| Receipt                | Recipient's observed/processed outcomes, distinct from publication                                   |
| Feature reference      | Content path/digest, runtime state/order, decision and blocker references                            |
| Assignment             | Feature revision, parent, accountable parties, scope/resources, current attempt and phase references |
| Resource claim         | Assignment/attempt, declared path or shared resource, acquisition/release outcome                    |
| Creation intent        | Stable request, allowed launch profile, logical identity and reconciled launch outcome               |

Implementation may combine tables where constraints remain explicit. Do not add a
second event store, vector database, separate daemon or generic event-sourcing layer.
Do not persist provider reasoning, credentials or a duplicate editable feature spec.
Message content and historical decisions/results are immutable; corrections append
linked revisions. Mutable delivery metadata cannot silently rewrite accepted content.

## R3. Minimal tool surface

One native Pi tool, proposed name `manifold`, exposes a strict discriminated `op`.
It uses the bound identity; callers cannot supply another sender/role to impersonate.
Unknown operations/fields, invalid IDs and unsafe paths reject before effects.

| Operation group | Proposed operations and required purpose                                                                                                                                                             |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Discover/read   | `status`, `peers`, `inbox`, `history`, `tasks`, `features`: bounded current state and canonical targets                                                                                              |
| Communicate     | `send`: recipient/body/correlation; `ack`: exact message after processing                                                                                                                            |
| Feature work    | `feature.record`: bind/refine a current feature; `feature.question`: correlated unresolved question; `feature.order`: update owner-authorized ordering; `feature.transition`: checked state/revision |
| Delegate        | `assign`: exact ready feature/scope and assignee; `create`: permitted logical team/agent intent                                                                                                      |
| Task handshake  | `report`, `finalize`, `complete`, `fail`: exact assignment, revision and evidence/body                                                                                                               |

These operation names are draft public contracts, not separate tools or existing
commands. Runtime schemas must enumerate each operation's exact fields before code.
Owner authorization originates only from the trusted human-input adapter, not an
arbitrary `feature.transition` or claimed tool argument. Launch execution is owned
by the selected Herdr integration after accepted creation intent.

Every mutating request has a stable actor-scoped `requestId`. Identical canonical
input returns the original durable result; a changed input with the same ID returns
`CONFLICT`. Canonicalization defines absent/default fields and preserves ordered
content; it cannot discard meaningful fields to manufacture equality. Read operations
do not acknowledge, finalize, authorize or mutate history.

Responses distinguish `ok`, durable result/reference, current observed delivery or
lifecycle outcome and explicit error. On failure after a commit, report the committed
reference/effect separately from subsequent publication/UI failure. Never turn an
unknown outcome into "nothing happened". Required error classes include invalid
request, denied, stale revision/attempt, conflict, busy, limit, storage unavailable,
transport degraded and unknown external effect. Errors contain safe actionable hints,
not credential-bearing raw exceptions. Inspect original receipts before retrying.

## R4. Durable send and recovery

1. Validate schema/size, binding, current manifest, recipient/project membership,
   directed permission and any assignment/feature revision.
2. In one SQLite transaction, reconcile `requestId`, append immutable message with
   explicit database sequence, and persist notification intent/result receipt.
3. Commit before returning `accepted:true`, publication or model-visible delivery.
4. Publish a small NATS hint for the recipient; record observed publication outcome.
   Publication/flush is not processing or successful model execution.
5. Recipient extension reconciles SQLite, records observation and schedules attention.
   It retrieves authorized bodies through the tool, not from arbitrary NATS payloads.
6. The actor explicitly acknowledges only after processing. Reading or timing out
   never acknowledges mail or completes an assignment.

Proposed subject namespace: `manifold.v1.<projectId>.<agentId>.inbox` with IDs
validated for subject safety. Hints carry only message/reference or inbox revision,
never credentials, full history or instructions granting authority. Direct unknown
publications cannot create messages, roles or work in SQLite.

NATS Core is sufficient; JetStream is not required. Reconnect uses bounded backoff;
startup and periodic database reconciliation recover missed/coalesced hints and
commit-before-publication interruption. Offline recipients are allowed. A broker
outage may return durable acceptance with `transport_degraded`; no false published
receipt is fabricated. Local reconciliation may discover committed inbox entries
while the broker is unavailable; report that path truthfully, not as NATS delivery.

Each recipient sees database-defined ordering/cursors, not timestamp or network
arrival order. Replay may publish/observe more than once; uniqueness and operation
receipts prevent duplicate durable acceptance. There is no claim of exactly-once
model inference or external filesystem/service effects. Inspect uncertain work.

## R5. Nonblocking model attention

The extension listens independently of the model. A normal `send` never waits for
another agent's turn, acknowledgment or final result. Reading `inbox` is immediate;
explicit bounded waits may be added only for a present dependency, not as the normal
coordination loop. No periodic model prompt is needed to keep sockets alive.

Maintain at most one outstanding attention notice per agent/relevant inbox revision:

- If idle and permitted to run, use a custom Pi message with `triggerTurn:true`.
- If busy, use queued `followUp` delivery by default, after current tool work ends.
- Use `steer` only for an explicitly permitted control case at Pi's safe boundary;
  do not asynchronously interrupt an atomic source operation.
- If paused/stopping, persist mail and show status without automatically resuming.
- Notification repeats, heartbeats and reconnects alone do not trigger more turns.

The notice contains trusted metadata, for example "pending Manifold inbox; inspect
it through the tool". Peer bodies enter context as tool results. Do not call
`sendUserMessage` for peer traffic or simulate keyboard-entered owner instructions.
Custom messages still consume model context/inference; they are not invisible learning.
The human-facing agent uses the same safe attention mechanism; pending questions
must not interrupt the owner continually or stall unrelated work.

Transport callbacks must not throw unhandled errors into the agent, publish stale
session identity or spin after a failed wake. Persisted unread state survives failed
attention. Reconsider attention only on an explicit resume/rebind or meaningful new
work, with deterministic tests preventing notification storms and starvation.

## R6. Assignment and completion protocol

Validate role/team permissions, current feature meaning/authorization, dependency
state, worker capacity and resource availability together when accepting dispatch.
Atomically record the assignment and exclusive conflicting claims. A worker may
receive communication while its single incoming execution assignment remains active.
Nested assignments reference their parent; the reporting/assignment graph is acyclic.

| Phase            | Authorized actor and required condition                                                                         |
| ---------------- | --------------------------------------------------------------------------------------------------------------- |
| Assigned         | Accountable assigner records exact goal/scope and recipient                                                     |
| Reported         | Assignee records final result/evidence after required subordinate reports are resolved; acknowledges assignment |
| Finalized        | Assigner records acceptance or in-scope change decision against that report; acknowledges report                |
| Completion sent  | Assignee records that final decision and required subordinate completion; acknowledges decision                 |
| Completed        | Assigner acknowledges the completion message; release claims only after a safe execution boundary               |
| Failed/cancelled | Explicit accountable decision, retained reason/effects and reconciliation of descendant/attempt ownership       |

An in-scope rework decision records a new linked report cycle; it does not overwrite
the old report or blindly replay its external effects. Changed feature meaning needs
new authority/current assignments. Exact replay of a phase request is idempotent;
stale or conflicting phase/revision/attempt requests reject.

Deadlines expose overdue work; they do not prove failure, kill processes or grant a
replacement writer. Failure/cancellation retains messages/results and blocks false
aggregate success. A failed child cannot leave a parent waiting forever for an
unreachable all-success predicate: the responsible actor must resolve or propagate it.
Message ACK, completed handshake, correct code, integrated delivery and owner feature
acceptance remain distinct. Project-defined acceptance owns the latter judgments.

## R7. Pi/Herdr lifecycle

Start session resources on `session_start` or explicit activation, not extension
factory/import. Validate root, manifest, database version, identity and live binding
before subscriptions or processing. Set status to bound/connected/degraded/paused
with evidence appropriate to each fact; connected is not "model working".

Herdr is the selected owner of pane/process operations; the extension requests and
records them. Do not also run the old Rust supervisor. Persist creation intent before
launch and reconcile observed Pi/pane identity afterward. Unknown launch outcome
blocks blind duplication. Owner/model/executable choices come from approved profiles;
message text cannot select arbitrary commands or weaken the sandbox.

On shutdown/switch, mark stopping, suppress new model attention, finish/record current
accepted operations, close owned subscriptions/timers and release only reconciled
bindings. Cleanup is idempotent and must not kill unrelated panes or the shared broker.
Unexpected death leaves history and pending operations recoverable. A vanished pane
is an observation, not proof that external side effects never occurred.

## R8. Storage, bounds and security

SQLite uses a supported local driver, WAL, foreign keys, explicit transactions,
`synchronous=FULL` and a bounded busy timeout. Prove driver/Pi compatibility under D3.
Reject corruption, incompatible schema, unsafe symlinks and conflicting root/project
bindings explicitly. No automatic deletion/reset/migration of unknown history.
These settings are design choices, not measured power-loss durability evidence.

Proposed initial finite limits, validated at activation and acceptance:

| Limit                        | Default / contract                                   |
| ---------------------------- | ---------------------------------------------------- |
| Active execution attempts    | 8 per project; configurable 1..64                    |
| Pending unprocessed messages | 64 per project; reject before accepting overflow     |
| Serialized message body      | 64 KiB UTF-8; reject, never truncate                 |
| Read page                    | 20 default, 1..50; stable continuation cursor        |
| SQLite busy wait             | 5 seconds; explicit failure/retry hint on exhaustion |
| NATS reconnect               | Backoff 1..30 seconds with bounded jitter            |
| Durable reconciliation       | 1 second target while active; no latency guarantee   |

Outstanding attention is coalesced independently of inbox size. Historical agents
do not count as live attempts, but retained identities are never reused as new agents.
Keep accepted messages until a separately specified retention/export policy exists;
reject resource exhaustion explicitly. Additional task/creation queue limits must be
fixed under D7 before those operations ship; no unbounded pending queue is permitted.
Control/closure traffic needs reserved capacity or a permitted drain/fail path so a
full inbox cannot permanently prevent completion; verify this before implementing caps.

V1 trusts owner-controlled local Pi processes, files and broker access. Enforce
membership and capabilities on every operation, but do not describe them as protection
against a hostile filesystem owner. Restricted direct routing is not private shared
history. Cross-project reads/subjects are rejected through supported APIs; there is
no multi-user identity/authorship service. Credential values stay host-side, outside
the manifest, database, tool output and Git. No cloud Durable Objects are required.
