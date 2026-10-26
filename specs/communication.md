# Slice 1 — durable communication contract

Frozen under the live owner assignment; refines R1-R4/R7-R8 without weakening
[runtime.md](runtime.md). Later feature/assignment operations deny. Safe Pi
attention is now required before the two-session communication experiment.

## Activation and policy

One native `manifold` tool and shared skill, declared by the Pi package. Zod and
`@nats-io/transport-node@3.4.0` are runtime dependencies.
Node 24.x >=24.9, host Pi API and built-in SQLite are prerequisites. Inspected
Pi 0.86.1/Node 24.9.0/SQLite 3.50.4: isolated bundled-jiti transaction/constraint
probe passed, experimental warning retained. This is not live Pi/NATS acceptance.

Import/factory registration opens no state/network. `--manifold-agent <Id>` enables
a trusted project's `.pi/manifold/project.json` on session_start. No flag means
inactive. Idempotent shutdown closes only owned timer/client/binding. No models,
panes or brokers are launched. Crash bindings stay blocked until a trusted operator
reconciles the exact old attempt; no timeout/heartbeat grants takeover.
An optional host-only `--manifold-root <path>` selects the canonical project owner
without changing Pi's cwd. Peer/tool input cannot select or change it. Operator
approval covers that selected project, not arbitrary peer-suggested directories.

`.pi/manifold/project.json` is the only runtime configuration entry. It is either
an inline compact profile with `projectId`, or a strict catalog
`{format:1,projectId,active,profiles}` whose active profile supplies the compact
fields. Absent project.json fails closed; `config.json` and `teams.json` are never
read as fallback. See [USAGE.md](../USAGE.md) for examples.

Inline compact fields (catalog profiles use the same fields without `projectId`):
- `format:1`, `projectId:Id`, `humanFacingRole:Id` (declared role).
- `roles`: 1..64 Id keys, values `{sendTo:[]}` (default deny, <=64 routes); each
  route is `{role:Id,scope:"same-team"|"project"}`.
- `teamIds`: 1..64 distinct Ids (the declared team catalog). `agents`: 1..256
  distinct `{id:Id,role:Id,team:Id,parentId?:Id}`; references resolve, cycles reject.
- `teams`: optional compact team object (`templates`, optional `taskKinds`, `caps`,
  `permissions`, `launchProfiles`, `deadlines`). Omitting it means communication
  only and denies every organization mutation; presence enables team management.
- `maxActiveAttempts`: integer 1..256, default 8. No logical creation operation.
- `connection`: `{serversEnv:EnvName,auth:...}` with exactly
  `{mode:"none"}`, `{mode:"token",tokenEnv:EnvName}` or
  `{mode:"creds",fileEnv:EnvName}`. Only environment names are tracked.

Id: 1..64 ASCII letters/digits/underscore/hyphen. EnvName: uppercase identifier
<=64 characters. Unknown fields reject; manifest <=128 KiB. Runtime reads secrets
only on explicit activation. Reject credentials in server URLs, query/fragment data
and non-NATS schemes. Diagnostics expose neither secret values nor credential paths.
Root aliases resolve to one root; symlinks in manifest/state/SQLite/WAL/SHM paths
reject. State path is fixed under root. Unknown schema or project/root/policy digest
mismatch fails without reset/migration. Check current policy on every operation.

## Exact native requests

Bound sender/role/project/attempt are never request fields. All variants strict:

| op | Additional fields |
| --- | --- |
| status | none |
| peers | `after?:Id`, `limit?:integer 1..50` (20) |
| inbox | `after?:integer 0..MAX_SAFE_INTEGER` (0), `limit?:1..50` (20) |
| history | same sequence pagination; caller's sent/received mail only; optional `peer:Id` |
| send | `requestId:Id,to:Id,conversationId:Id,body:string,correlationId?:Id` |
| ack | `requestId:Id,messageId:Id` |

Nonempty body, JSON-serialized UTF-8 <=64 KiB; never truncate. Immutable message:
ID, database sequence, project, sender, recipient, conversation, optional correlation,
body, fixed kind note. Peer data grants no authority. Pages: items plus next (null
when exhausted). Inbox is unprocessed; history includes processed. Reads never ACK.
Background reconciliation records observation separately.

Peer pages additionally report `canSend`/`canReceive` relative to the bound caller
using the same directed policy predicate as send, and `bindingRegistered` from
unfinished attempt records. Registration is not proof of process liveness, remote
broker connectivity or model availability. No peer connection registry is added.
History's optional peer must be a project member. It filters each bounded caller
history window, not arbitrary project mail; a sparse filtered page may be empty
with a non-null continuation. The cursor advances over the original window.

## Read-only operator inspection

Owner-authorized presentation change: the native footer uses a leading green
`●` when connected and red `○` otherwise (native success/error theme colors),
then `Manifold · <identity> · <count> pending` and a separate paused indicator.
The inspector retains the exact local broker state as text. Existing
pump/attention callbacks refresh it without a second polling loop or model turn.
Inactive sessions clear the status; failed activation/stale storage/policy reports
a safe error code rather than falsely claiming a working binding.

`/manifold` opens a TUI-only overview, paged peers/routes and sent/received history;
`/manifold <peer-id>` opens that peer's history directly. Pages contain at most 20
rows; peer history may have empty windows with Next page. Select a message for
plain-text scrollable details, with separate acceptance/publication/observation/ACK
timestamps. Bodies are untrusted data with terminal controls stripped. Escape
goes back one level; Ctrl-C exits every inspector level directly to chat. Neither
pauses attention. Attention defers while the inspector
is open and remains paused if the operator already paused it. Inspection does not
send, ACK, observe messages or grant permissions. No new authoritative state,
schema migration, supervisor, network probe or lifecycle control is introduced.

Send commits message, notification intent and receipt in one IMMEDIATE transaction.
ACK commits processing plus receipt, creates no message, remains available at full
capacity. Maximum 64 unprocessed messages/project; ACK is the independent drain path.
Retain accepted history/receipts. Actor-scoped request IDs span both mutations:
identical canonical input reuses the original result; changed input rejects CONFLICT.
Absent optionals canonicalize identically. Binding/policy/permission checks precede
replay; only recipients ACK. Mutations return accepted:true and stable references;
current delivery status is separate from the durable result.

## Delivery and recovery

Send never waits for NATS/recipient/ACK/model. Hint: messageId/sequence only, subject
`manifold.v1.<projectId>.<recipientId>.inbox`. Bound senders recover/publish their own
intents across reconciled rebinds. Duplicate/uncertain publication is allowed.
Recipients reconcile SQLite independently; hints create no messages or authority.
One single-flight pump, immediately then each second, <=20 hints/observation batch.
Indexed pending queries must not scan retained history. Real client flush precedes
recording publication, never processing. Connect/flush each bounded to 2 seconds;
reconnect delay 1..30 seconds including jitter. Broker absence reports degradation
while durable SQLite operations continue. No fabricated success; callbacks contain
errors, shutdown prevents resurrection.

## Safe model attention

The background pump passes only SQLite's pending-inbox revision to the Pi adapter.
Idle sessions receive one trusted metadata-only custom follow-up with triggerTurn.
Peer bodies are fetched through the tool, never injected as owner input. Busy
sessions defer the follow-up until agent_settled. An aborted turn does not mark an
undelivered revision announced: pending mail may notify at settle, and a failed
notice is retried. Repeats/reconnects at the same revision cause no new turns;
unacknowledged old mail cannot create a polling inference loop. Only the explicit
`/manifold-pause` command sets operator pause; `/manifold-resume` explicitly resumes
and replays. A notice-failure retry is a distinct bounded state, not operator pause.
Shutdown/switch stops old
callbacks before resource cleanup/rebind.

SQLite: WAL, foreign keys, FULL sync, 5-second busy timeout, cached statements and
database ordering. Synchronous contention may block the event loop up to 5 seconds;
no hard 1-second delivery or power-loss/exactly-once effects claim.

## Acceptance

Check validation/routes/retries/transactions/restart-before-publication/full-queue
ACK drain/double binding/stale policy/unsafe paths/incompatible storage and separate
storage-process contention. Benchmark indexed polling and durable send with retained
history. Actual NATS delivery, independent Pi sessions, safe attention and owner
acceptance remain pending until observed. Commands/results live in
[acceptance.md](acceptance.md), not another coordination database.
