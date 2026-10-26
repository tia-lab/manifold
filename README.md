# Manifold

Manifold is a small, project-specific coordination system for independent Pi
agents in Herdr: durable asynchronous communication over NATS, plus opt-in team
management — planning, dispatch, launches and lifecycle — backed by one local
SQLite database.

## Index

- [What This Is](#what-this-is)
- [What This Is Not](#what-this-is-not)
- [Core Conventions](#core-conventions)
- [The two config files](#the-two-config-files)
- [Installation](#installation)
- [Quick Start](#quick-start)
- [The teams selector](#the-teams-selector)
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

## The two config files

| File                       | Owns                                                                              | Required                     |
| -------------------------- | --------------------------------------------------------------------------------- | ---------------------------- |
| `.pi/manifold/config.json` | identity, roles, `sendTo` routes, `teamIds`, agents, connection, `teams` selector | yes                          |
| `.pi/manifold/teams.json`  | templates, topologies, task kinds, caps, permissions, launch profiles, deadlines  | only when `teams` is enabled |

Both validate against strict Zod schemas (`src/types/policy.ts`,
`src/types/org.ts`); malformed files fail closed with `INVALID_REQUEST`.

## Installation

Load this Pi package normally (`pi install`), set the host environment
references, and activate with the agent flag. There is no build step: Pi loads
the TypeScript extension directly, with the installed Pi/TUI/typebox SDK as
local peers.

## Quick Start

```sh
pi --manifold-agent <declared-agent-id>
```

Optionally select a canonical root explicitly:

```sh
pi --manifold-agent <declared-agent-id> --manifold-root <absolute-path>
```

No flag means no state or network startup. Use `/manifold` for the read-only
inspector; use the native `manifold` tool for messages and organization work.

## The teams selector

A field in `config.json` decides whether team management is active:

| Value                  | Behavior                                                  |
| ---------------------- | --------------------------------------------------------- |
| `false` (default)      | communication only; every organization mutation is denied |
| `true`                 | load the canonical `.pi/manifold/teams.json`              |
| `"path/to/teams.json"` | load that in-root path (no symlinks, no escape)           |

A selected but missing or invalid teams file fails closed with `INVALID_REQUEST`.

## Communication

`send`, `inbox`, `ack`, `peers`, `history` and `status` route messages through
directed role/team permissions. Recipients may be offline; accepted work is
recoverable from durable state. Idle agents may be awakened with safe Pi
attention; busy agents get coalesced queued notices. Messages are fetched
through the tool, never injected as human instructions.

## Organization and team management

When `teams` is enabled, `teams.json` owns team templates (member slots,
topology, bounds, retire policy), task kinds, caps and per-role permissions
(`mayAssign`, `mayDispatch`, `mayCreateTeam`, `mayScaleTeam`, `mayRetireTeam`,
`mayProposeTemplate`).

Organization operations are `org.status`, `org.blueprint`, `org.teams`,
`org.tasks`, `org.assignments`, `org.ready`, `org.launches`, `team.create`,
`team.scale`, `team.drain`, `team.retire`, `team.propose`,
`team.propose-change`, `team.launch`, `team.reconcile`, `task.create`,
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

`teams.json` may carry owner-approved `launchProfiles` (Pi executable, model,
canonical cwd, target pane/tab). A launch happens only through explicit
`launch: true`, `team.launch`, or the operator path; no peer message can supply
a profile, model, cwd, pane, tab or credential. Uncertain launches block blind
duplication until the owner maps an observed Herdr identity back with
`team.reconcile` or `/manifold-reconcile`.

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
| `/manifold [peer]`                     | read-only inspector: routes, history, teams, tasks, launches |
| `/manifold-release <agentId> [reason]` | end one crashed agent's live attempt, audited                |
| `/manifold-reconcile {...}`            | map an observed Herdr identity to a launch intent            |
| `/manifold-pause` / `/manifold-resume` | suspend/resume attention without losing mail                 |
| `/manifold-activate {...}`             | operator-only activation with agentId/root/servers           |

## Examples

`examples/` holds four organized, schema-validated examples, each in a folder
with its JSON files and a README: `01-communication-only`,
`02-engineering-workflow`, `03-research-mesh`, `04-sequential-pipeline`.
`examples/communication.config.json` and `examples/communication.teams.json`
are shared test fixtures; do not delete or rename them without updating their
four references.

## Current limits

- Live session termination and live watchdog timer/notice behavior remain
  unverified; owner feature acceptance has not been claimed.
- The live NATS test is opt-in and requires an authorized broker.
- Permission enforcement is at the Manifold API; it is not a filesystem sandbox.
- The `org.blueprint` op (teams-config summary) retains its historical name
  because `org.teams` is the paged team-list op.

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

- [AGENTS.md](AGENTS.md) — working rules and current authorization.
- [Manifold onboarding skill](.pi/skills/manifold-onboard/SKILL.md) — fresh-agent handoff.
- [Specification index](specs/README.md), [product](specs/product.md),
  [runtime](specs/runtime.md), [communication](specs/communication.md),
  [organization](specs/organization.md), [engineering](specs/engineering.md),
  [structure](specs/structure.md), [acceptance](specs/acceptance.md).
- [Architecture](docs/architecture.md), [layer-2 organization](docs/layer2-organization.md).
