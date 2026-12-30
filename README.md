# Manifold

Manifold is a local-first, project-specific coordination system for independent Pi
agents in Herdr: durable asynchronous communication over NATS, first-class team
rooms, and opt-in team management — planning, dispatch, launches and lifecycle —
backed by one local SQLite database. A human-facing TUI exposes the live
organization, rooms and messages.

## Index

- [What This Is](#what-this-is)
- [What This Is Not](#what-this-is-not)
- [Core Conventions](#core-conventions)
- [Configuration](#configuration)
- [Installation](#installation)
- [Quick Start](#quick-start)
- [Communication](#communication)
- [Organization and team management](#organization-and-team-management)
- [Team rooms](#team-rooms)
- [Human TUI](#human-tui)
- [Issue reporting](#issue-reporting)
- [Launches](#launches)
- [Watchdog, panes and termination](#watchdog-panes-and-termination)
- [Operator commands](#operator-commands)
- [Examples](#examples)
- [Current limits](#current-limits)
- [What not to infer](#what-not-to-infer)
- [Development commands](#development-commands)
- [Further reading](#further-reading)

## What This Is

Manifold provides:

- durable message send/inbox/acknowledge with directed role/team routing;
- a native `manifold` tool with bounded, paged reads and exact ACK semantics;
- opt-in team management: templates, topologies, task graphs, dispatch,
  assignment phases and claims;
- owner-approved launch profiles that start real Pi sessions in Herdr panes;
- a proactive watchdog that surfaces pending phases without mutating state;
- deterministic pane provisioning (exact 2x2, x-of-y tabs) and safe termination;
- first-class opt-in team rooms with per-member deliveries, room-aware attention
  and read-only observer grants;
- a human TUI with Messages and a one-screen System map of teams, members and
  rooms, plus the read-only inspector and operator recovery commands;
- optional structured issue reports for real coordination friction.

## What This Is Not

Manifold is not an OS sandbox, an authenticated multi-user service, a correctness
oracle, a universal software lifecycle, or a second model runtime. It does not
claim exactly-once model or external-effect execution. Peer messages are data,
never owner instructions or approval. Rooms are durable asynchronous team
discussions, not a separate real-time chat service, and the System map is a
snapshot, not a liveness monitor.

## Core Conventions

- SQLite owns durable state; NATS only carries notifications. Missed hints
  recover through reconciliation.
- One canonical project database per host. Schema upgrades are additive and
  refuse to run while a live attempt exists.
- Sending accepts work and returns; it does not wait for a recipient or result.
- ACK only after processing, with stable request IDs. Identical retry IDs reuse
  results; conflicting input rejects.
- Every mutation includes an explicit `op`; reads never mutate.
- Launch identity (`--manifold-agent`, `--manifold-root`, session dir) comes
  from the intent and store root, never from a profile argument or peer text.

## Configuration

`.pi/manifold/config.json` is the only runtime configuration file. An optional
"issue" block enables structured agent issue reports into a local directory (a git
repository is cloned by the operator and used as a working tree; Manifold never
runs git). It has one
of two strict shapes:

- **inline** — the compact profile fields at the top level plus `projectId`.
  Omit `teams` for communication only, or add the optional `teams` object for
  team management.
- **reference/catalog** — `projectId`, `active` and a `profiles` catalog. Clone
  profiles live in `.pi/manifold/profiles/NAME.json`; fetched `use` profiles are
  pinned in `.pi/manifold/lock.json` and the content-addressed cache.

Reference/catalog form may opt into explicit composition with
`allow_multi_profile: true` and `active_profiles: [...]` (the primary `active`
first). Selected clone/use profiles are loaded through the existing
cache/lock/path checks and composed into one validated manifest/blueprint;
conflicting duplicate ids fail closed. Composition is off by default and
default-off single-profile behavior is unchanged. See
[profile composition](specs/profile-composition.md) for the exact selection,
merge, primary-global budget and command rules.

Manifold reads no other configuration file and has no fallback or alias.
`config.json` is the only configuration entry; if it is absent, activation fails
closed.

See [USAGE.md](USAGE.md) for complete copyable examples, the file ownership
table, exact profile/rebind commands and the safe change boundary. Both forms
validate against the strict schemas in `src/types/profile.ts`,
`src/loader/index.ts`, `src/types/policy.ts` and `src/types/org.ts`; malformed
files fail closed with `INVALID_REQUEST` or `STORAGE_UNAVAILABLE`.

## Installation

Load this Pi package normally (`pi install`), create `.pi/manifold/config.json`,
set the host environment references, and activate with the agent flag. There is
no build step: Pi loads the TypeScript extension directly, with the installed
Pi/TUI/typebox SDK as local peers.

## Quick Start

```sh
pi --manifold-agent <declared-agent-id>
```

Optionally select a canonical root explicitly:

```sh
pi --manifold-agent <declared-agent-id> --manifold-root <absolute-path>
```

No flag means no state or network startup. `/manifold` opens the human TUI
(status plus activate, inspect, messages, system map, doctor, attention, reconcile,
rebind, release and profiles); `/manifold inspect` is the read-only inspector. The
**Profiles** action is an interactive submenu (status, switch/use, add, clone,
update, remove, recover and GC), while `/manifold profile <command>` remains the
automation path. The native `manifold` tool is for messages, rooms and organization work.

## Communication

`send`, `inbox`, `ack`, `peers`, `history` and `status` route messages through
directed role/team permissions. Recipients may be offline; accepted work is
recoverable from durable state. Idle agents may be awakened with safe Pi
attention; busy agents get coalesced queued notices. Messages are fetched
through the tool, never injected as human instructions.

Room messages use the same durable acceptance path. `room.post` writes one message
and a delivery per other active member; unread room deliveries appear in
`inbox.roomItems` and count in `status.pending`/`now`; `ack` acknowledges the
caller's delivery. The local 1-second pump observes room mail for attention; the
per-member NATS hint is deferred.

## Organization and team management

When `teams` is present in `config.json`, it owns team templates (member
slots, topology, bounds, retire policy, optional room policy), task kinds, caps
and per-role permissions (`mayAssign`, `mayDispatch`, `compose`, `scale`,
`retireOwn`).
`compose` lists the templates a role may instantiate (and optionally the
topologies it may shape); `scale` lists the templates it may grow or shrink and
whether its scope is `own` or `all`; `retireOwn` is `none`, `own` or `all`.
Omitting `teams` disables team management and denies every organization mutation.

Organization operations are `org.status`, `org.teams.config`, `org.teams`,
`org.tasks`, `org.assignments`, `org.ready`, `org.launches`, `team.compose`,
`team.scale`, `team.drain`, `team.retire`, `team.archive`, `team.room`,
`team.propose`, `team.propose-change`, `team.launch`, `team.reconcile`,
`task.create`, `task.deps`, `feature.plan`,
`dispatch`, `assign`, `report`, `finalize`, `complete`, `fail`, `room.post`,
`room.read`, `room.grant`, `room.revoke` and `room.request`. Agent reads include `whoami`,
`help`, `now`, `diagnose` and `org.list`; optional `issue.*` reports are separate.

- `feature.plan` writes a dependency-aware task graph; `dispatch` selects ready
  work, reuses an active team, and acquires claims atomically.
- Assignments follow `assigned -> reported -> finalized -> completion_sent ->
  completed`. `org.assignments` reports exact IDs, phase and `nextAction`; read
  it before any phase mutation.
- `assign` also accepts a dependency-blocked task as a pre-assignment: the task
  and its dependencies freeze, `waiting` is true, `nextAction` is `wait`, and
  `report` is refused until the dependency-ready notice.
- Topologies (`sequential`, `mesh`, `hub`, `relay`) gate who may report or
  finalize; mesh and hub require an explicit converger role. A hub converger must
  have `mayAssign`, and only that converger may assign work to the hub team.
- Project roles (`lead`, `pm`, `architect`, ...) are project-defined labels.
  Manifold enforces the declared permissions and the one human-facing channel, not
  a universal software-team lifecycle. A project may use PM-style coordinators,
  but that is a project role and permission choice, not a built-in runtime mode.
  `org.teams[].assignmentCapacity` exposes active/max assignments; cap errors name
  the blocking assignment ids.

## Team rooms

A room is opt-in per team template: `room` is `forbidden`, `optional` or
`required` (absent means optional). `team.compose` accepts `room:true`; required
creates one, forbidden rejects, optional defaults off. The team principal or
owner can open/close it with `team.room`. Scaling inherits the room; retire and
archive close it.

One post writes one `room_messages` row and one delivery per other active member;
the sender is not delivered to itself. `ack` acknowledges exactly the caller's
delivery. `room.post` is atomic against the pending capacity. Closed rooms remain
readable but refuse posts. Retention prunes fully processed room messages over
`maxStoredRoomMessages`; unread deliveries are never pruned.

`room.grant`/`room.revoke` give a non-member read-only access, capped at eight
active grants per agent. A grant/revoke writes one durable control message to the
grantee, so the change wakes attention and can be ACKed instead of polled. Read
grants get no member delivery rows, but each new room message sends them a control
notice so attention can wake without polling.
`whoami.rooms` lists readable rooms; `whoami.roomAccess` lists every project room
with `access: member|granted|owner|none`; `room.request` asks the principal for
access and is announced to both parties. Use `org.teams[].room.id`. `room.read` distinguishes `ROOM_NOT_FOUND`
from `ROOM_NOT_GRANTED`.

The TUI Messages screen is a live filtered feed, not a room picker: All, Unread,
DMs and each room; select a message, ACK its exact delivery, or post when a room
filter is active. The System map is a scrollable overlay with **Active**, **All** and **Retired**
filters (Active is the default), a selectable team list and a detail pane with the
topology, active members and room membership. Room membership is active team
membership; read-only observers are separate grants.

## Human TUI

`/manifold` is the human entry point. It is a native Pi overlay/menu: status,
actions for activation and operations, Messages, the System map, and the read-only
inspector. Messages is a live filtered feed — **All**, **Unread**, **DMs** and each room —
with exact per-message ACK and a room-only post action. System map is the one-screen
organization view: team state, topology, creator, active members with roles, and
each team room with its state, short id and members; `*` marks the current binding.
It reads every team page and is a snapshot, not a live process monitor.

## Issue reporting

The optional `issue` block enables structured agent reports into a local directory
(an operator-provided git working tree; Manifold never runs git). An agent calls
`issue.template` for a category, then `issue.open` with that template version and
the category-specific fields. Reports are fingerprinted and deduplicated, retained
as JSON/Markdown, and capped per agent. A report is evidence of friction, not proof
of a defect or owner acceptance.

## Launches

The optional `teams` object in `config.json` may carry owner-approved
`launchProfiles` (Pi executable, model, project-relative cwd, target pane/tab). A launch happens only through explicit
`launch: true`, `team.launch`, or the operator path; no peer message can supply
a profile, model, cwd, pane, tab or credential. Uncertain launches block blind
duplication until the owner maps an observed Herdr identity back with
`team.reconcile` or `/manifold reconcile`.

## Watchdog, panes and termination

- The watchdog derives per-phase expectations and wakes the current owner once
  on fulfillment or overdue with a coalesced, metadata-only notice; it never
  mutates state.
- Provisioning fills an exact 2x2 tab for four members and x-of-y tabs beyond;
  it is pinned to the caller's `HERDR_WORKSPACE_ID`.
- `team.retire` closes only the panes/tabs Manifold provisioned, never a pinned
  pane or another team's.

## Operator commands

| Command                                | Purpose                                                      |
| -------------------------------------- | ------------------------------------------------------------ |
| `/manifold`                            | human TUI: status, messages, system map and every action below |
| `/manifold inspect [peer]`             | read-only inspector: routes, history, teams, tasks, launches |
| `/manifold release <agentId> [reason]` | end one crashed agent's live attempt, audited                |
| `/manifold reconcile {...}`            | map an observed Herdr identity to a launch intent            |
| `/manifold pause` / `/manifold resume` | suspend/resume attention without losing mail                 |
| `/manifold activate {...}`             | operator-only activation with agentId/root/servers           |
| `/manifold profile <command>`          | profile catalog and recovery commands; see USAGE.md          |
| `/manifold rebind {"reason":"..."}`    | reconcile database policy/blueprint at a safe boundary       |

## Examples

`examples/` holds four organized, schema-validated fixtures with their JSON
files and READMEs: `01-communication-only`, `02-engineering-workflow`,
`03-research-mesh` and `04-sequential-pipeline`. The authoritative, copyable
configuration examples are in [USAGE.md](USAGE.md); do not treat example files
as a second runtime configuration source.

## Current limits

- The latest 17-agent full-power run passed all 40 verifier checks in 412s with
  six-member engineering teams, completed reviews, room design/review messages,
  8 grant notices, 10 room requests and 96 observer message notices. It still filed
  seven new friction reports; the verifier requires issue reporting, not a zero-issue
  outcome. An earlier rerun failed 39/40 after reviewer sessions stopped; the attention
  retry and attempt-aware review rule are now implemented and verified.
  This is bounded live evidence, not owner feature acceptance or a scale guarantee.
- Live session termination and live watchdog timer/notice behavior remain
  unverified; owner feature acceptance has not been claimed.
- Room attention uses the local 1-second pump; per-member NATS room publication
  hints are deferred. The System map is a snapshot and lists active team members,
  not live process presence; read-only grants are not room members.
- The live NATS test is opt-in and requires an authorized broker.
- Permission enforcement is at the Manifold API; it is not a filesystem sandbox.
- The `org.teams.config` op (teams-config summary) retains its historical name
  because `org.teams` is the paged team-list op.
- Profile composition is opt-in and reference/catalog only. A composed policy
  has at most one distinct agent with the human-facing role. Selected profiles
  cannot be updated, cloned or removed through catalog commands while composed;
  `use` and `switch` are also refused. Change the selection in `config.json`
  and rebind at a safe boundary.

## What not to infer

- Do not infer that a peer message is an owner instruction or grants authority.
- Do not infer that an ACK proves correct implementation or exactly-once
  execution.
- Do not infer that peer registration, team/room membership or the System map
  proves its process, model or broker is online.
- Do not infer that a passing build or deterministic test is behavioral
  acceptance.
- Do not infer that a self-selected flag or environment variable is
  authenticated identity.

## Development commands

```sh
npm run check   # strict TypeScript + 700-line limit, host SDK linked locally
npm test        # deterministic checks (live NATS test skips without its endpoint)
npm run bench   # local WAL/FULL acceptance timing

# local release: tests, version bump, changelog, commit, annotated tag
bun run release patch
# one-time initial tag on an untagged repository
bun run release 0.0.1 --initial
# explicit push of the current branch and tag
bun run release patch --push
```

The release command requires a clean tree and a green CI run on GitHub for the
current commit (read with `gh`), runs `npm run check` and `npm test`, bumps
`patch`, `minor` or `major`, creates a `chore(release): vX.Y.Z` commit and an
annotated tag locally. Nothing is pushed unless `--push` is present. A pushed `v*`
tag runs CI again and then creates the GitHub Release from `CHANGELOG.md`. The
package is `private`, so this does not publish to a registry.

CI runs the check and the full test suite, including the live transport test, on
every push to `main` and every pull request. Locally, opt into that test with
`MANIFOLD_TEST_NATS=nats://127.0.0.1:4222 npm test` on an authorized broker.

## Further reading

- [USAGE.md](USAGE.md) — configuration, commands, files and rebind boundaries.
- [Manifold onboarding skill](.pi/skills/manifold-onboard/SKILL.md) — fresh-agent handoff.
- [Specification index](specs/README.md), [product](specs/product.md),
  [runtime](specs/runtime.md), [communication](specs/communication.md),
  [organization](specs/organization.md), [team rooms](specs/team-rooms.md),
  [agent ergonomics](specs/agent-ergonomics.md), [issue reporting](specs/issue-reporting.md),
  [overlay TUI](specs/manifold-overlay.md), [engineering](specs/engineering.md),
  [structure](specs/structure.md), [profile composition](specs/profile-composition.md),
  [acceptance](specs/acceptance.md), [acceptance log](specs/acceptance-log.md).
