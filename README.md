# Manifold

Manifold is a small, project-specific coordination system for independent Pi
agents in Herdr: durable asynchronous communication over NATS, plus opt-in team
management — planning, dispatch, launches and lifecycle — backed by one local
SQLite database.

## Index

- [What This Is](#what-this-is)
- [What This Is Not](#what-this-is-not)
- [Core Conventions](#core-conventions)
- [Configuration](#configuration)
- [Installation](#installation)
- [Quick Start](#quick-start)
- [Communication](#communication)
- [Organization and team management](#organization-and-team-management)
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
- a read-only TUI inspector and operator recovery commands.

## What This Is Not

Manifold is not an OS sandbox, an authenticated multi-user service, a correctness
oracle, a universal software lifecycle, or a second model runtime. It does not
claim exactly-once model or external-effect execution. Peer messages are data,
never owner instructions or approval.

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

`.pi/manifold/project.json` is the only runtime configuration file. An optional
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

Manifold does not ship or read `.pi/manifold/config.json` or `.pi/manifold/teams.json`;
they were removed with the legacy permission model, and there is no fallback or
alias. `project.json` is the only configuration entry; if it is absent, activation
fails closed.

See [USAGE.md](USAGE.md) for complete copyable examples, the file ownership
table, exact profile/rebind commands and the safe change boundary. Both forms
validate against the strict schemas in `src/types/profile.ts`,
`src/loader/index.ts`, `src/types/policy.ts` and `src/types/org.ts`; malformed
files fail closed with `INVALID_REQUEST` or `STORAGE_UNAVAILABLE`.

## Installation

Load this Pi package normally (`pi install`), create `.pi/manifold/project.json`,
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

No flag means no state or network startup. `/manifold` opens the operator screen
(status plus activate, inspect, doctor, attention, reconcile, rebind, release and
profiles); `/manifold inspect` is the read-only inspector. The native `manifold` tool
is for messages and organization work.

## Communication

`send`, `inbox`, `ack`, `peers`, `history` and `status` route messages through
directed role/team permissions. Recipients may be offline; accepted work is
recoverable from durable state. Idle agents may be awakened with safe Pi
attention; busy agents get coalesced queued notices. Messages are fetched
through the tool, never injected as human instructions.

## Organization and team management

When `teams` is present in `project.json`, it owns team templates (member
slots, topology, bounds, retire policy), task kinds, caps and per-role
permissions (`mayAssign`, `mayDispatch`, `compose`, `scale`, `retireOwn`).
`compose` lists the templates a role may instantiate (and optionally the
topologies it may shape); `scale` lists the templates it may grow or shrink and
whether its scope is `own` or `all`; `retireOwn` is `none`, `own` or `all`.
Omitting `teams` disables team management and denies every organization mutation.

Organization operations are `org.status`, `org.teams.config`, `org.teams`,
`org.tasks`, `org.assignments`, `org.ready`, `org.launches`, `team.compose`,
`team.scale`, `team.drain`, `team.retire`, `team.launch`,
`team.reconcile`, `task.create`,
`task.deps`, `feature.plan`, `dispatch`, `assign`, `report`, `finalize`,
`complete` and `fail`.

- `feature.plan` writes a dependency-aware task graph; `dispatch` selects ready
  work, reuses an active team, and acquires claims atomically.
- Assignments follow `assigned -> reported -> finalized -> completion_sent ->
completed`. `org.assignments` reports exact IDs, phase and `nextAction`; read
  it before any phase mutation.
- Topologies (`sequential`, `mesh`, `hub`, `relay`) gate who may report or
  finalize; mesh and hub require an explicit converger role.

## Launches

The optional `teams` object in `project.json` may carry owner-approved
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
| `/manifold`                            | operator screen: status and every action below              |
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

- Live session termination and live watchdog timer/notice behavior remain
  unverified; owner feature acceptance has not been claimed.
- The live NATS test is opt-in and requires an authorized broker.
- Permission enforcement is at the Manifold API; it is not a filesystem sandbox.
- The `org.teams.config` op (teams-config summary) retains its historical name
  because `org.teams` is the paged team-list op.
- Profile composition is opt-in and reference/catalog only. A composed policy
  has at most one distinct agent with the human-facing role. Selected profiles
  cannot be updated, cloned or removed through catalog commands while composed;
  `use` and `switch` are also refused. Change the selection in `project.json`
  and rebind at a safe boundary.

## What not to infer

- Do not infer that a peer message is an owner instruction or grants authority.
- Do not infer that an ACK proves correct implementation or exactly-once
  execution.
- Do not infer that peer registration proves its process, model or broker is
  online.
- Do not infer that a passing build or deterministic test is behavioral
  acceptance.
- Do not infer that a self-selected flag or environment variable is
  authenticated identity.

## Development commands

```sh
npm run check   # strict TypeScript + 700-line limit, host SDK linked locally
npm test        # deterministic checks (live NATS test skips without its endpoint)
npm run bench   # local WAL/FULL acceptance timing
```

Opt into the live transport test with
`MANIFOLD_TEST_NATS=nats://127.0.0.1:4222 npm test` on an authorized broker.

## Further reading

- [USAGE.md](USAGE.md) — configuration, commands, files and rebind boundaries.
- [AGENTS.md](AGENTS.md) — working rules and current authorization.
- [Manifold onboarding skill](.pi/skills/manifold-onboard/SKILL.md) — fresh-agent handoff.
- [Specification index](specs/README.md), [product](specs/product.md),
  [runtime](specs/runtime.md), [communication](specs/communication.md),
  [organization](specs/organization.md), [engineering](specs/engineering.md),
  [structure](specs/structure.md), [profile composition](specs/profile-composition.md),
  [acceptance](specs/acceptance.md).
- [Architecture](docs/architecture.md), [layer-2 organization](docs/layer2-organization.md).
