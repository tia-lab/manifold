# Manifold usage

Practical configuration and operation guide. The normative contracts are in
[`specs/`](specs/README.md); this page is the short operator path.

## One entry point

`.pi/manifold/config.json` is the only runtime configuration file. Manifold reads
no other configuration file and has no fallback. If `config.json` is absent,
activation fails closed:

```text
STORAGE_UNAVAILABLE: .pi/manifold/config.json is required; provide an inline profile or profile catalog.
```

The file has exactly one of two strict shapes:

1. **Inline configuration** — the compact profile fields at the top level, plus
   `projectId`. Best for one project with one configuration.
2. **Reference/catalog** — `projectId`, `active` and a catalog of named profiles
   in `.pi/manifold/profiles/`. Best for multiple profiles or fetched profiles.

Do not mix fields from the two shapes; unknown or mixed fields are refused with
`INVALID_REQUEST`.

### Existing databases

For an existing **v2** database, stop live work, write `config.json`, and run
`/manifold rebind {"reason":"config.json cutover"}` at a safe boundary. The
manifest shape has no separate `teams` selector, so database metadata does not
match until that rebind; activation and operations fail closed rather than
silently reinitializing history.

This does not upgrade an old-policy **v1** database: the version/policy guard
blocks it and there is no migration path here. Do not reset history to force it.

## Minimal communication-only configuration

The smallest valid project is `examples/config.example.json` (eight keys, one agent, no teams):
copy it to `.pi/manifold/config.json` and activate.

Create `.pi/manifold/config.json` at the project root:

```json
{
	"format": 1,
	"projectId": "example-project",
	"humanFacingRole": "lead",
	"roles": {
		"lead": { "sendTo": [{ "role": "worker", "scope": "same-team" }] },
		"worker": { "sendTo": [{ "role": "lead", "scope": "same-team" }] }
	},
	"teamIds": ["main"],
	"agents": [
		{ "id": "lead", "role": "lead", "team": "main" },
		{ "id": "worker", "role": "worker", "team": "main" }
	],
	"limits": { "maxActiveAttempts": 8, "reservedAttempts": 1 },
	"connection": {
		"serversEnv": "MANIFOLD_NATS_SERVERS",
		"auth": { "mode": "none" }
	}
}
```

Omitted fields use the schema defaults:

| Field                   | Meaning                                                                                                                                                |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `format`                | Literal `1`.                                                                                                                                           |
| `projectId`             | Stable project identity. It must match the existing database; changing it is refused.                                                                  |
| `humanFacingRole`       | The one role that talks to the owner.                                                                                                                  |
| `roles`                 | 1..64 role entries. `sendTo` is default-deny; each route is `{ "role": "...", "scope": "same-team" }` or `"project"`.                                  |
| `teamIds`               | 1..64 declared team names.                                                                                                                             |
| `agents`                | 1..256 agents: `id`, `role`, `team`, optional `parentId`. Roles and teams must resolve.                                                                |
| *(activation limits)*   | Not a profile field: `config.json` `limits` carry `maxActiveAttempts` (default `8`, range 1..256), the reserved-attempt budget and optional `maxStoredMessages` / `maxStoredRoomMessages` retention caps. |
| `connection.serversEnv` | Name of the environment variable holding NATS server URLs. Only the name is stored.                                                                    |
| `connection.auth`       | `{"mode":"none"}`, `{"mode":"token","tokenEnv":"..."}` or `{"mode":"creds","fileEnv":"..."}`. Credentials stay in the environment/file, never in JSON. |
| `teams`                 | Optional team-management object. Omit it for communication only.                                                                                       |

Start a session from the project root:

```sh
pi --manifold-agent lead
```

or select the canonical root explicitly:

```sh
pi --manifold-agent lead --manifold-root /absolute/path/to/project
```

`/manifold activate` is the operator equivalent (JSON is required):

```text
/manifold activate {"agentId":"lead","root":"/absolute/path/to/project"}
```

Set the referenced environment variables outside the repository, for example:

```sh
export MANIFOLD_NATS_SERVERS=nats://127.0.0.1:4222
```

Without a broker, durable local operations still work; transport reports
degradation. Never put tokens, passwords or credential paths in `config.json`.

## Optional teams

Add a top-level `teams` object to the same inline file. It uses the compact
profile team shape: `templates`, optional `taskKinds`, `caps`, `permissions`,
`launchProfiles` and `deadlines`. A complete, validated example is
[`examples/config.teams.example.json`](examples/config.teams.example.json): one `squad`
template, task kind, caps, permissions and a launch profile.

```json
{
	"format": 1,
	"projectId": "example-project",
	"humanFacingRole": "lead",
	"roles": {
		"lead": { "sendTo": [{ "role": "worker", "scope": "same-team" }] },
		"worker": { "sendTo": [{ "role": "lead", "scope": "same-team" }] }
	},
	"teamIds": ["main"],
	"agents": [
		{ "id": "lead", "role": "lead", "team": "main" },
		{ "id": "worker", "role": "worker", "team": "main" }
	],
	"limits": { "maxActiveAttempts": 8, "reservedAttempts": 1 },
	"connection": {
		"serversEnv": "MANIFOLD_NATS_SERVERS",
		"auth": { "mode": "none" }
	},
	"teams": {
		"templates": {
			"main": {
				"memberSlots": [
					{ "role": "lead", "count": 1 },
					{ "role": "worker", "count": 1 }
				],
				"topology": { "mode": "sequential" },
				"bounds": {
					"minMembers": 2,
					"maxMembers": 2,
					"maxConcurrentAssignments": 1
				},
				"acceptedTaskKinds": ["task"],
				"retirePolicy": { "mode": "owner" }
			}
		},
		"taskKinds": { "task": { "template": "main" } },
		"permissions": {
			"lead": {
				"mayAssign": true,
				"mayDispatch": true,
				"compose": { "templates": ["main"] },
				"scale": { "templates": ["main"], "scope": "all" },
				"retireOwn": "all"
			},
			"worker": {}
		}
	}
}
```

`permissions.<role>.readProjectAssignments` (default `false`) lets that role read the
project assignment list with `org.assignments {scope:"project"}`. Non-owners receive a
redacted summary: id, task, team, assigner, assignee, state, nextAction and timestamps.
Goal, acceptance, exclusions, claims and evidence are never returned. The owner always
sees full project records.

`launchProfiles` are optional owner-approved launch settings. Their `cwd` is
relative to the project root. Configuration does not launch anything by itself:
a launch still requires an explicit `launch: true`, `team.launch` or the operator
path. Peer messages can never supply a profile, model, cwd, pane or credential.

## Reference/catalog form

Use the catalog when you need more than one profile or want read-only fetched
profiles. The strict shape is:

```json
{
	"format": 1,
	"projectId": "example-project",
	"active": "local",
	"limits": { "maxActiveAttempts": 8, "reservedAttempts": 1 },
	"profiles": {
		"local": { "mode": "clone" }
	}
}
```

A clone profile is stored at `.pi/manifold/profiles/local.json`. It uses the same
compact profile format as the inline form, but without `projectId`:

```json
{
	"format": 1,
	"humanFacingRole": "lead",
	"roles": {
		"lead": { "sendTo": [{ "role": "worker", "scope": "same-team" }] },
		"worker": { "sendTo": [{ "role": "lead", "scope": "same-team" }] }
	},
	"teamIds": ["main"],
	"agents": [
		{ "id": "lead", "role": "lead", "team": "main" },
		{ "id": "worker", "role": "worker", "team": "main" }
	],
	"connection": {
		"serversEnv": "MANIFOLD_NATS_SERVERS",
		"auth": { "mode": "none" }
	}
}
```

Clone files are tracked and editable. Editing one changes the effective policy;
an active session will report `STALE_POLICY` until the change is reconciled.

For a remote read-only profile, add a `use` entry:

```json
{
	"format": 1,
	"projectId": "example-project",
	"active": null,
	"limits": { "maxActiveAttempts": 8, "reservedAttempts": 1 },
	"profiles": {
		"eng": {
			"mode": "use",
			"source": {
				"kind": "git",
				"url": "ssh://git@example.com/team/profiles.git"
			},
			"version": "v1.2.0"
		}
	}
}
```

Then fetch/pin it and activate it explicitly:

```text
/manifold profile update eng
/manifold profile use eng
```

Startup is offline: it reads the local pointer, lock, cache and journal and never
fetches. `use` profiles require `.pi/manifold/lock.json` plus a cache blob; both
are generated by the commands. `add`, `update`, `use`, `switch`, `clone` and
`remove` are catalog commands and refuse on inline configuration before writing
anything. `status` and `gc` work in both forms.

Remote sources are only the implemented forms:

- `git:` sources (including `https`, `ssh`, `git`, `file` and scp-like syntax;
  host Git handles SSH credentials);
- `url:` sources, HTTPS only, public, no userinfo, query or fragment;
- a bare `https://` argument to `/manifold profile add` is treated as a URL source.

There is no paste/import command, arbitrary configuration URL, token-in-URL
support, or automatic source discovery.

### Composing selected profiles

Composition is opt-in and exists only in the reference/catalog form. It combines
explicitly selected clone/use profiles into one effective manifest and one
optional blueprint. The primary is `active`; `active_profiles[0]` must equal
it. There is no implicit all-profiles mode.

`.pi/manifold/config.json`:

```json
{
	"format": 1,
	"projectId": "example-project",
	"active": "core",
	"allow_multi_profile": true,
	"active_profiles": ["core", "research"],
	"limits": { "maxActiveAttempts": 8, "reservedAttempts": 1 },
	"profiles": {
		"core": { "mode": "clone" },
		"research": { "mode": "clone" }
	}
}
```

Both named profiles are compact clone files. They declare the same `lead`,
`engineer` and `researcher` roles and the same connection; shared definitions
must be identical. They differ in `teamIds`, agents and the activation `limits`
of their project files:

`.pi/manifold/profiles/core.json`:

```json
{
	"format": 1,
	"humanFacingRole": "lead",
	"roles": {
		"lead": { "sendTo": [
			{ "role": "engineer", "scope": "project" },
			{ "role": "researcher", "scope": "project" }
		] },
		"engineer": { "sendTo": [{ "role": "lead", "scope": "project" }] },
		"researcher": { "sendTo": [{ "role": "lead", "scope": "project" }] }
	},
	"teamIds": ["core"],
	"agents": [
		{ "id": "lead", "role": "lead", "team": "core" },
		{ "id": "eng-1", "role": "engineer", "team": "core" }
	],
	"connection": { "serversEnv": "MANIFOLD_NATS_SERVERS", "auth": { "mode": "none" } }
}
```

`.pi/manifold/profiles/pm-managed.json`:

```json
{
	"format": 1,
	"humanFacingRole": "lead",
	"roles": {
		"lead": { "sendTo": [
			{ "role": "engineer", "scope": "project" },
			{ "role": "researcher", "scope": "project" }
		] },
		"engineer": { "sendTo": [{ "role": "lead", "scope": "project" }] },
		"researcher": { "sendTo": [{ "role": "lead", "scope": "project" }] }
	},
	"teamIds": ["research"],
	"agents": [
		{ "id": "research-1", "role": "researcher", "team": "research" }
	],
	"connection": { "serversEnv": "MANIFOLD_NATS_SERVERS", "auth": { "mode": "none" } }
}
```

The effective policy has both teams and all three agents. Activation limits
(`maxActiveAttempts`, `reservedAttempts`) are declared once in `config.json`;
profiles never carry them and composition never sums them. If the selected
profiles define `teams`, all of them must define it;
template, task-kind, permission and launch-profile ids are unioned, and identical
shared definitions deduplicate. Unequal duplicate ids, unequal `lead` routing,
or a different `connection` fail with `CONFLICT`. After identical-agent
deduplication, at most one distinct agent may use the human-facing role; two
such agents fail `CONFLICT` (zero is allowed). An identical shared agent
deduplicates. Default-off single-profile policies keep their existing behavior.
Record ids `constructor` and `toString` are ordinary own keys, not inherited
`Object.prototype` members; `__proto__` is reserved in a composed selection and
is refused with `INVALID_REQUEST`. The primary's `caps` and `deadlines` are
authoritative.

While composition is enabled, `status`, `recover`, `gc` and `add` work.
`update`, `clone` and `remove` are refused for any name in `active_profiles`;
`use` and `switch` are refused entirely. Change the selection by editing
`config.json` and rebinding at a safe boundary. Selected inputs must remain
valid: a missing or mismatched lock/cache/clone fails closed, and any pending
journal requires `/manifold profile recover`.

Selected `add` never refetches or repins: it is an idempotent no-op only when the
existing lock/cache SHA-256 and byte count are healthy; otherwise it is refused
with `CONFLICT` or `STORAGE_UNAVAILABLE` before fetch or writes. Disable
composition at the safe boundary, run `/manifold profile update NAME`, then
re-enable it. Unselected adds and default-off repair behavior are unchanged.
`status` uses the same selected-input validation as loading; an invalid selected
input reports `compositionError` and no healthy policy/blueprint digests.

## Files: edit or leave alone

| Path                                                  | Owner       | Edit?                                                                |
| ----------------------------------------------------- | ----------- | -------------------------------------------------------------------- |
| `.pi/manifold/config.json`                           | project     | **Yes** — the only runtime configuration entry.                      |
| `.pi/manifold/profiles/NAME.json`                     | project     | **Yes** for clone profiles; tracked and editable.                    |
| `.pi/manifold/lock.json`                              | Manifold    | No — pins fetched `use` profiles. Regenerate with `update`.          |
| `.pi/manifold/cache/`                                 | Manifold    | No — ignored content-addressed cache and rollback material.          |
| `.pi/manifold/journal.json`                           | Manifold    | No — transient operation journal; use `recover`.                     |
| `.pi/manifold/operator.lock`                          | Manifold    | No — transient command lock; do not delete while a command runs.     |
| `.pi/manifold/state/`                                 | Manifold    | No — SQLite database, WAL and SHM; authoritative history.            |
| `.pi/manifold/sessions/<agent>/`                      | Pi launcher | No — ignored session transcripts.                                    |

`config.json`, clone files, `lock.json`, cache and runtime state have separate
jobs. Do not copy, rename or hand-edit generated files to change policy.

## Commands

One command: `/manifold`.

- `/manifold` opens the TUI home — status, activate, inspect, messages, system map, doctor,
  attention, reconcile, rebind, release and profiles. Every action below is a menu entry.
  **Profiles** is an interactive submenu for status, switch/use, add, clone, update,
  remove, recover and GC; `/manifold profile <command>` remains the automation path.
  **System map** defaults to **Active** teams, with **All** and **Retired** filters,
  scrollable selection and a detail pane showing topology, active members and room
  membership. `[`/`]` scroll the detail pane; `r` refreshes.
- `/manifold <verb> [args]` runs the same action directly (automation, scripts, panes).

Create a configuration explicitly (activation never scaffolds one):

```text
/manifold init <agent-id> <role>
```

It writes a minimal, schema-validated `.pi/manifold/config.json` (same shape as
`examples/config.example.json`) and refuses when a configuration already exists. Then
`/manifold activate`.

| Command                                                  | Purpose                                                                                   |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `pi --manifold-agent ID [--manifold-root PATH]`          | Activate a session with the declared agent identity.                                      |
| `/manifold activate {"agentId":"ID","root":"/abs/path"}` | Operator activation (optional `servers`).                                                 |
| `/manifold`                                              | TUI home: status and every operator action.                                               |
| `/manifold inspect [PEER]`                               | Read-only inspector: routes, history, teams, tasks, launches.                             |
| `/manifold doctor [ROOT]`                                | Read-only diagnostics: configuration, digests, broker reference, identity and capacity.   |
| `/manifold profile status [NAME]`                        | Show mode, active profile, digests, cache/lock state, journal and database matching.      |
| `/manifold profile add NAME SOURCE VERSION`              | Fetch and add a catalog `use` profile; does not activate it. Selected names only no-op when healthy, otherwise refuse before fetch. |
| `/manifold profile update NAME [VERSION]`                | Refetch/pin a `use` profile; rebinds if active. Refused for a selected composed profile.  |
| `/manifold profile use NAME`                             | Activate a catalog profile when `active` is null. Refused while composition is enabled.   |
| `/manifold profile switch NAME`                          | Switch an already active catalog to another profile. Refused while composition is enabled. |
| `/manifold profile clone NAME`                           | Turn a `use` profile into an editable clone. Refused for a selected composed profile.      |
| `/manifold profile remove NAME`                          | Remove an inactive profile; a clone is archived first. Refused for a selected composed profile. |
| `/manifold profile recover`                              | Converge an interrupted catalog operation from the journal.                               |
| `/manifold profile gc`                                   | Remove unreferenced cache material under the operator lock.                               |
| `/manifold rebind {"reason":"..."}`                      | Reconcile the database policy/blueprint with the active configuration at a safe boundary. Shows a read-only preflight and refuses named blockers before writing. |
| `/manifold rebind {"reason":"...","plan":true}`         | Read-only rebind preflight: show blockers, live attempts, generation and target digests without changing metadata. |
| `/manifold pause`, `/manifold resume`                    | Pause/resume attention only; they do not reload configuration.                            |
| `/manifold release AGENT [reason]`                       | End one crashed agent's live attempt, audited; also works before activation or schema migration. |
| `/manifold reconcile {...}`                              | Map an observed Herdr launch identity to its recorded intent.                             |

`/manifold profile migrate` no longer exists. A pre-existing journal whose
operation is `migrate` is recover-only, but `recover` requires the catalog form:
restore the reference `config.json`, run `/manifold profile recover`, then adopt
the inline form. The inline form does not accept a pending journal.

## Operations (agent reference)

Every call is one JSON object with `op` and only the listed fields (`Id` = 1–64 of
`[A-Za-z0-9_-]`). What *you* may do is not in this file: read `whoami.permissions` and the active
teams blueprint. Identifiers come from results (`whoami`, `org.assignments`, `org.teams`,
`org.tasks`), never from prose. A minimal valid project is `examples/config.example.json`.

### Session and reads
- `status` — binding, project, pending count (unread DMs + unread room deliveries).
- `whoami` — identity, permissions, your teams, room memberships/grants and open assignments, capacity.
- attention — durable unread mail wakes an idle session. If a settled turn leaves unread mail, it is re-notified with backoff instead of being treated as processed.
- `now` — the same identity view plus assignments with `nextAction`, the nearest
  deadlines, and the pending count in one call. When mail is pending it also returns
  `pendingMessages` (id, sender, conversationId, kind, createdAt; max 5) and
  `pendingRooms` (room, message id, sender, conversationId; max 5).
- `help` `{for?}` — the authoritative field list and a scaffolded example for one
  operation (or every operation name). Generated from the same schema, so it cannot drift.
  For `issue.open` it also returns `requiredByCategory`; category-specific fields are
  required in addition to the common set. It does not require an activation.
- `diagnose` — read-only: configuration digests, database version/matching, broker
  reference. Works without an activation, so an agent can report a precise blocker.
- `peers` `{after?, limit?, fields?}`; `inbox` `{after?, limit?, fields?}` (unread room
  deliveries appear in `roomItems` when present);
  `history` `{after?, limit?, peer?, fields?}`. Each peer reports `canSendTo` and
  `canReceiveFrom` (direction is from you); `canSend`/`canReceive` remain as aliases.
  `fields` projects list items to the named
  keys (presentation only; storage and acceptance are unchanged).
- `org.status`; `org.teams.config`;
  `org.list` `{kind: "teams"|"tasks"|"assignments"|"phases"|"ready"|"launches", after?, limit?, assignment?, scope?, fields?}`
  is the paged read for those six lists (`assignment` is required for `phases`);
  `org.teams` `{after?, limit?}` includes each team's `room` (`{id, closedAt}|null`) and
  `assignmentCapacity` (`{active, max}`);
  `org.tasks` / `org.ready` `{after?, limit?}`;
  `org.assignments` `{after?, limit?, scope?}` (your work; the owner sees all; each item has `nextAction`).
  Only `org.assignments` has a `scope` field; `org.teams` and `org.tasks` are unscoped
  project reads. `scope` defaults to `self`; `scope:"project"` requires
  `permissions.<role>.readProjectAssignments` and otherwise returns `DENIED` — never
  a successful empty page. With permission, non-owners get the redacted summary,
  owners get full records. `now` uses project scope when allowed.
  `org.phases` `{assignment, after?, phase?, contentAfter?, chunk?}` — assignment is
  required; this is a read, not a send;
  `org.launches` `{after?, limit?, intent?}`.

### Team rooms

The human `/manifold` screen exposes **Messages**: a live feed with **All**,
**Unread**, **DMs** and per-room filters. Select a message to inspect it, `a`
acknowledges an unread delivery exactly, and `p` posts when the active filter is a
room. The feed refreshes every second and includes readable room history plus DMs.
Observers with read grants can read; posting is refused unless the bound identity is
an active team member.

Template policy: room is forbidden, optional or required (absent means optional). team.compose room:true chooses a room for an optional template; the template bound always wins. Principal/owner controls runtime changes with team.room. Observers use room.grant for read-only access. `room.grant` and `room.revoke` write one durable control message to the grantee; that message appears in inbox/now.pendingMessages and is the wake/event to ACK. `whoami.rooms` lists readable rooms; `whoami.roomAccess` lists every project room with access `member|granted|owner|requested|none`. `room.read` throws on denial (`ROOM_NOT_FOUND` / `ROOM_NOT_GRANTED`); catch per room. A new room message sends each active read-grant reader a control notice; it is not a member delivery. `room.read` returns `ROOM_NOT_FOUND` for an unknown id and `ROOM_NOT_GRANTED` for an existing room without access; use `org.teams[].room.id`, request access with `room.request` if needed, wait for the control notice, then retry.

- `room.post` `{requestId, room, conversationId, body, correlationId?}` — one durable
  room message and one delivery per other active team member; the sender is not a
  delivery. The post is refused atomically if any recipient is at the pending cap.
- `room.read` `{room, after?, limit?}` — room history for active members, explicit
  read-only readers, or owner oversight. Reading never ACKs. Every item carries
  `sequence`; pass the last returned sequence as `after` to paginate, and use `next`
  when present. Unknown ids return `ROOM_NOT_FOUND`; known rooms without access return
  `ROOM_NOT_GRANTED`.
- `ack` `{requestId, messageId}` — acknowledges the caller's delivery of a room
  message, exactly like a DM; unread room deliveries are never pruned.

### Messaging
- `send` `{requestId, to, conversationId, body, correlationId?}` — `conversationId` is yours to
  choose for a new thread; reuse it for replies.
- `ack` `{requestId, messageId}` — the exact id; reading does not ack.
- `room.digest` `{room}` — a deterministic, bounded re-orientation summary: capped distinct participants, total message count, your unread count against the durable cursor (never advanced by a digest), and the last 10 message headers with a truncated literal body preview. Same access as `room.read`.
- `send` with `{priority: true, reason: "…"}` interrupts: only a role holding `canInterrupt` (blueprint field or `member.grant`) may send it, it draws on its own per-recipient ration of 8 unread items and writes one append-only `priority_sends` audit row with the mandatory reason, and it surfaces a marked follow-up notice that lists priority mail first — it cannot force a stopped session to run.

### Planning and assignment
- `task.create` `{requestId, feature, kind, deps?, body}` — creates an unassigned task. `feature` is a free-form project label, not a foreign key; there is no feature create/list registry. Reuse the label for related tasks. `assign` remains the authoritative owner operation; `org.tasks` returns the active assignment's `assignee` (or `null`).
- `task.deps` `{requestId, task, deps}`.
- `feature.plan` `{requestId, feature, tasks: [{ref, kind, deps?, body}]}` — the same free-form feature label groups the graph; no separate feature record is created.
- `assign` `{requestId, task, team, assignee?, parent?, goal, exclusions?, acceptance, claims?}`.
  Path claims must be project-relative (for example `src/queue.ts`); absolute paths
  are rejected with an example. A claim conflict names both the requested claim and
  the active assignment holding the overlapping scope. A team concurrency `LIMIT`
  error names the team's active/max capacity and blocking assignment ids; read
  `org.teams[].assignmentCapacity` before a batch of assignments.
  `task.create` is definition-only: it has no team or assignee field; use `assign`
  for the single authoritative binding. Unfinished deps appear in `waitingOn`;
  `blockedBy` lists only failed/cancelled deps. A dependency-blocked task may be
  pre-assigned: the task becomes assigned and its deps freeze, but the assignment
  returns `waiting:true` and `nextAction:"wait"`. `report` is refused until every
  dependency is done; promotion sends a control notice, clears `waiting`, and changes
  `nextAction` to `"report"`.
- `dispatch` `{requestId, task, goal, acceptance, exclusions?, claims?, assignee?, parent?}` —
  the coordinator selects the team; it never takes a `team` field.
- `report` `{requestId, assignment, evidence}`.
- `finalize` `{requestId, assignment, decision: "accept"|"rework", rationale?}` — assigner only.
  `accept` must omit `rationale`; `rework` requires it. `accept` finalizes the report;
  after the assignee `complete`s, the assigner runs `finalize accept` again to
  acknowledge `completion_sent` and reach `completed`.
- `complete` `{requestId, assignment, evidence}` — assignee only.
- `fail` `{requestId, assignment, reason, outcome?: "failed"|"cancelled"}`.
- `assignment.close` `{requestId, assignment, outcome: "completed"|"failed", evidence?, reason?}` —
  one terminal verb; `completed` requires `evidence` and maps to `complete`, `failed`
  requires `reason` and maps to `fail`.

`evidence` is plain text or the result object itself. Objects are encoded exactly once by
Manifold; a JSON string is still accepted, but never stringify it twice. Wake notices
carry the pending count and up to three senders, never message bodies.

### Issue reporting (optional)

Enabled only when `.pi/manifold/config.json` has an active block:

```json
"issue": {
  "active": true,
  "path": "/abs/path/to/issues",
  "categories": ["bug", "ergonomics", "docs", "workflow", "feature"]
}
```

`path` is an existing absolute local directory. For a private GitHub repository,
clone it with SSH yourself and point `path` at the working tree; Manifold performs
no git, clone, commit or push operation. Absent or `active:false` disables the
feature. The block is part of the policy digest, so changing it follows the normal
rebind boundary.

- `issue.template` `{category}` — the required fields, enums, example and
  `templateVersion` for one of the five categories. No write. Also returns the
  `manifold-issue` skill name.
- `issue.open` `{requestId, category, templateVersion, title, summary, severity,
  affected, evidence, ...categoryFields, extend?, forceNew?, newReason?}` — validates,
  deduplicates and writes `ISS-<id>.json` plus a rendered `.md` under `path`.
  Returns `{created}` or `{extended, reportCount}`. An exact fingerprint extends;
  a near match is `CONFLICT` with candidates; `forceNew` requires `newReason`.
  Same `requestId` with identical input replays the receipt; different input is
  `CONFLICT`. `help` for `issue.open` reports the category-specific required fields under
  `requiredByCategory`; the shared `required` list is only the common part.
- No close, reopen, status or resolution. Issues are append-only reports; humans
  review and commit them in the configured directory.

### Teams (permission-checked)
- `team.compose` `{requestId, template, size?, topology?, name?, reason, launch?, room?}` — room is allowed only for an optional template; required creates one and forbidden rejects true.
- `team.scale` `{requestId, team, add?: {agent, role, profile?}, remove?, reason, launch?}` —
  when `launch` is true and `profile` is omitted, the template slot's profile for that
  role is used; if the slot has none, the request is refused with the field named.
- `team.launch` `{requestId, intent}`.
- `team.reconcile` `{requestId, intent, outcome, observedName?, observedPane?, agent?, evidence?}`.

`launch:true` is **asynchronous**. The tool call returns the team and launch rows in
`launching`; it does not wait for agent startup. Short pane-provisioning reads remain
bounded synchronous. The launch pump observes the exact name and
pane and settles `launched`; after `profile.timeoutMs + 5s` without observation it
settles `uncertain`, then `failed` after another grace period. Use `org.launches` to
watch the transition. `team.reconcile` remains the manual exact-identity path. A
same-session extension reload adopts its existing attempt; a definitively dead
process is reaped with an audit row, while another live process gets `CONFLICT`.
- `team.room` `{requestId, team, enabled, reason}` — principal or owner opens or closes an optional room; required cannot be closed, forbidden cannot be opened.
- `room.grant` / `room.revoke` `{requestId, room, agent, reason}` — principal or owner grants read-only observer access (max 8 active grants per agent) or revokes it; the grantee receives one durable control notice.
- `member.grant` `{requestId, agent, capability, scope?, expiresAt?, reason}` — adds one
  capability to one member with **no rebind and no restart**. Grantable capabilities are exactly
  the blueprint permission fields: `mayAssign`, `mayDispatch`, `compose {templates}`,
  `scale {templates, scope?}`, `retireOwn`, `readProjectAssignments`. `retireOwn` may be
  granted only as `own`, never `all`. A grant may only ADD what the role's blueprint permission
  does not already give — the blueprint stays the only owner of removal, so a grant can never
  weaken or revoke a blueprint capability (that is a fenced blueprint edit). Who may grant: the
  owner, or an actor whose effective permission already holds that capability and who created the
  target's team; nobody delegates authority they lack. The grantee must be a declared member.
  Limit: 16 active grants per agent. `expiresAt` is absolute epoch milliseconds; omit it for a
  grant that does not expire. The grantee receives one durable control notice and the capability
  applies on its next operation.
- `member.revoke` `{requestId, agent, capability, scope?, reason}` — revokes that exact grant
  (same capability and scope), effective immediately for the next operation, and writes the same
  kind of control notice. Revoking needs the same authority as granting. Both ops are authority
  mutations, so a session fenced by a rebind cannot use them.
- `room.request` `{requestId, room, reason}` — a non-member asks the team principal for read access; both requester and principal receive control messages. It does not grant access.
- `team.drain` / `team.retire` / `team.archive` `{requestId, team}` — retire and archive close the room; drain leaves it open for wrap-up.

Role, template and slot names are project data: never assume `lead`, `pm` or `worker`. Error codes
and their exact recovery are in `skills/manifold/SKILL.md`.

## Safe change, reload and rebind boundary

Change `config.json` or an active clone only when no work is in flight:

- no active assignments or unreleased claims;
- no requested, launching or uncertain launches;
- no waiting expectations;
- every live bound agent, active team member and peer party with unprocessed
  mail still resolves to a role in the new policy (reserved `control` assignment
  notices are not peer parties and never block a rebind).

Idle live attempts are allowed. Each attempt is pinned to the policy generation
it started under. A rebind advances the project generation for new sessions;
old sessions keep read, message and ACK access but authority mutations fail with
`STALE_POLICY` until they restart. Active work still blocks the boundary because
its claims and permissions cannot safely change mid-flight.

Then:

1. Optionally run `/manifold rebind {"reason":"describe the change","plan":true}`
   to see capacity blockers and target compatibility without writing.
2. Edit `config.json` (or the active clone file).
3. Run `/manifold rebind {"reason":"describe the change"}` at that boundary.
4. Start a new session, or explicitly re-activate an old one, to receive the
   new generation and its authority.

`/manifold rebind` is idempotent when already current and writes no audit row
for a no-op. It refuses active assignments, claims, pending launches and waiting
expectations with `CONFLICT` and writes nothing. It also refuses a changed
`projectId`, a different canonical root, removal of a live bound agent, or
references that would strand active members, task kinds, templates, retire
permission or launch profiles.

Do not use `/manifold pause` as a configuration reload: it only suppresses
attention. Do not edit `lock.json`, the cache, the journal or the database to
force a change.

## Common failures

| Result                                                                                                      | Meaning and recovery                                                                                                          |
| ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `STORAGE_UNAVAILABLE: .pi/manifold/config.json is required; provide an inline profile or profile catalog.` | Create the inline or catalog file. Legacy files do not substitute.                                                            |
| `INVALID_REQUEST` with a schema detail                                                                      | Fix the named field; mixed inline/catalog fields and unknown fields are refused.                                              |
| `INVALID_REQUEST` on `allow_multi_profile` / `active_profiles`                                              | Composition is opt-in. Set `allow_multi_profile: true` and an explicit, unique, in-catalog `active_profiles` list whose first entry is `active`. Inline config cannot use either field. A selected profile owning a `__proto__` definition key is also refused; `constructor`/`toString` remain valid own ids. |
| `CONFLICT` on a composition or a selected-profile command                                                   | Shared duplicate ids or connection/human-facing definitions differ, or a catalog command tried to mutate a selected profile. Make shared definitions identical; change selection in `config.json` at a safe boundary. |
| `STORAGE_UNAVAILABLE` on a selected composition input or journal                                            | A selected lock/cache/clone is missing or mismatched, or a journal is pending. Repair the named input or run `/manifold profile recover`; do not delete history. |
| `STORAGE_UNAVAILABLE` naming `/manifold profile update NAME`                                                | A `use` profile's lock/cache is missing or mismatched; run the named update.                                                  |
| `STORAGE_UNAVAILABLE` naming `/manifold profile recover`                                                    | An interrupted catalog operation or malformed lock/journal; run recover. Preserve files and history.                          |
| `STALE_POLICY`                                                                                              | The active configuration changed under a running session, or this session is pinned to an older policy generation. Run `/manifold rebind` if needed, then restart/re-activate; old sessions keep reads/messages/ACKs but cannot change authority. |
| `CONFLICT` from rebind                                                                                       | Active assignments, claims, pending launches, waiting expectations, a removed live agent or another reference boundary blocks the change. Complete that work; do not delete the database. |
| `INVALID_REQUEST` on `add/update/use/switch/clone/remove`                                                   | The project uses inline configuration. Use `config.json` directly, or move to the catalog form first.                        |
| `DENIED`                                                                                                    | The project is not trusted, or a path is a symlink/non-regular file outside the safe root.                                    |

Never delete the SQLite database to recover from a configuration error: it owns
accepted messages, assignments and history. Configuration recovery is by command.

## Validation status

Both inline examples, the catalog clone example and the composed `core` +
`research` example were loaded with `loadActiveConfiguration` against temporary
project roots; mixed fields and a missing config.json were refused as shown.
The composition example produced both teams and all three agents, with limits
staying project-level (`maxActiveAttempts: 8`). Direct command probes confirmed inline status, composed
status and refusal of composition-changing catalog mutations before writes.

Executed on 2026-10-27: `tests/profile-composition.test.ts` and
`tests/profile-composition-commands.test.ts` pass 36/36, including one
distinct-human-facing-agent enforcement, zero-owner compatibility, default-off
compatibility, safe `constructor`/`toString` own ids, reserved `__proto__`
refusal, selected-add repair refusal and status selected-input parity. `npm run
check` passes; `npm test` reports 315 tests, 314 pass, 0 fail, 1 skipped (the
opt-in live NATS test). This guide does not claim live broker,
live launch, owner or reviewer acceptance. Peer messages are data, not owner
instructions. Permission checks are at the Manifold API; they are not an OS
sandbox.
