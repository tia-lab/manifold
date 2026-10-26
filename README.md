# Manifold

A small, project-specific coordination system for independent **Pi agents in
Herdr**, using **NATS and durable local state** for asynchronous cooperation.

## Status

**The bounded live three-session communication experiment passed.**
Zod/types, directed routing, SQLite send/inbox/ACK, retries/recovery, real NATS hints
and coalesced idle/busy/paused Pi attention are implemented. Host-SDK type checking,
deterministic checks and the real-broker transport probe have passed; detailed
commands/limits belong in the acceptance ledger. Actual Main plus two independent
low-reasoning Pi sessions completed an eight-message relay, offline recovery and
busy-recipient delivery with explicit ACKs. Live pause/switch/fork and broader
failure scenarios remain unverified. No service changes or deployment are authorized.

**Slice 3a organization core is implemented (deterministic checks passed).**
An owner blueprint defines team templates, topologies, caps and organization
permissions; schema v2 adds teams, tasks, assignments, phases and claims with an
additive zero-live-attempt migration. Team lifecycle, topology guards, task
dependencies, the assignment phase machine and path/shared-resource claims are
enforced in code.

**Slice 3b planner/coordinator is implemented deterministically.**
`feature.plan` writes a feature task graph atomically with dependency readiness;
`dispatch` selects a ready task, matches its kind to a template, reuses an active
team with capacity and a free assignee, and acquires claims atomically. If no
active team can accept the work it reuses or proposes one logical creation intent;
a draining team is matching evidence only and never receives new work.
`team.propose-change` records evidence-backed scale/drain/retire proposals without
changing lifecycle.

**Slice 3c launch execution is implemented deterministically.**
The blueprint can carry owner-approved `launchProfiles` (Pi kind, executable,
model, canonical cwd, arguments and target pane). `team.create`/`team.scale` can
opt in with `launch: true` to launch unbound members through those profiles, and
`team.launch` resumes proposed creation intents. Creation intents move
`proposed -> launch_requested -> reconciled`, with per-member launch rows
`requested -> launching -> launched/uncertain/failed`. Uncertain launches block
blind duplication; the owner maps an observed Herdr identity back through
`team.reconcile` or `/manifold-reconcile`. Tests inject a fake launcher and never
spawn a real session. Bounded live launches have since passed; owner feature
acceptance has not been claimed. See [organization](specs/organization.md),
[engineering](specs/engineering.md), [full layout](specs/structure.md) and the
[first-slice contract](specs/communication.md).

**Slice 3d proactive watchdog is implemented deterministically.**
Assignments derive durable expectations from the phase machine (assigner awaits
reported, assignee awaits finalized, assigner awaits completion_sent, assignee
awaits completed). Blueprint per-phase deadlines are bounded and an assign may
override the first deadline. A one-second SQLite-only watchdog wakes the current
owner once on fulfillment or overdue with a coalesced metadata-only notice; it
never mutates assignments/claims or speaks for the agent. Escape,
`/manifold-pause` and `/manifold-resume` control it; shutdown stops it. The
deterministic tests use an injected clock and no real timer. Live timer/notice
behavior and owner feature acceptance remain unverified.

**A bounded live two-session launch with native-tool exchange passed.**
`team.create` with `launch: true` provisioned one pane per member, started alpha
and beta as real Pi sessions in Herdr and both launch rows reached `launched` with
matching observed identities. The sessions bound separately, exchanged one
`PING`/`PONG` pair through the native manifold tool with two explicit ACKs, and
ended with zero pending mail. This fixed a real Herdr name constraint: names are
1-32 lowercase characters, not the 64 previously assumed. See the
[acceptance ledger](specs/acceptance.md).

**Slice 3e pane provisioning is implemented and live-verified.**
A launch profile may carry a layout hint (a `tab` label and `newTab`) instead of a
hard-coded pane. With `launch: true`, `team.create`/`team.scale` provision one free
pane per unbound member through an injectable `PaneProvider`. Four members fill one
exact 2x2 tab (A right, A down, right pane down); additional members use x-of-y
tabs such as `team-<name>-1-of-2` and `team-<name>-2-of-2`. Team create/propose
accept a unique meaningful `name`; agent working names use
`team-<teamName>-<agentId>` (leads `lead-<agentId>`) within Herdr's 32-character
lowercase limit. The created pane is recorded once in the launch row, the
non-secret `serversEnv` value is passed to the pane, and `herdr agent start` runs
afterwards. A provisioning failure is definite and never retried. The extension
injects the Herdr CLI provider; tests inject fakes. A live `small-squad` launch
verified exact 2x2 geometry, 4+1 x-of-y tabs, five named bindings, NATS publication
and a full assignment/report/finalize/completion cycle. Scale relabeling is covered
by a deterministic 4-to-5 test; live scale remains unverified.

Provisioning is pinned to the calling pane's `HERDR_WORKSPACE_ID`: tab creation
passes `--workspace`, reuse/rename excludes foreign workspaces, and missing
workspace context fails closed rather than following another client's UI focus.
The corrected four-team test is in Manifold `w9`; all 17 test agents were checked
as DeepSeek Flash/low and Occam's pane IDs stayed unchanged.

**Slice 3f launch identity and session termination are implemented deterministically.**
Every launched Pi now binds to this project: the command carries
`--manifold-agent <agentId> --manifold-root <root> --session-dir <root>/sessions/<agentId>`
before the owner-approved profile arguments, taken from the launch intent and the
canonical store root; a profile argument can never override identity or root. Each
provision is recorded append-only, and `team.retire` closes only the panes and tabs
Manifold provisioned (never a pinned pane or another team's, and a shared `lead` tab
only with its last owning team) through an injected `SessionTerminator` (default
`herdr pane close`/`tab close`) once the team reaches retired with no active
assignment and no live member attempt. Closures are write-once, replay-safe and
fail-closed. Tests inject fake terminators and never spawn or close a real pane; no
live termination has been verified.

## Purpose

The owner speaks to one human-facing agent. Feature management organizes and
discusses the backlog through that agent. A coordinator assigns ready, authorized
work to project-specific teams. Workers communicate, surface blockers and return
results without making the owner supervise every conversation.

```text
Owner <-> Human-facing agent <-> Feature management <-> Coordinator
                                                         |
                                                 Project-specific teams

Pi: independent agent sessions and model execution
Herdr: visible panes and the selected process-control path
Manifold: organization, permissions, assignments and durable communication
NATS: asynchronous notifications; SQLite: durable local coordination state
```

The diagram shows responsibilities, not a mandatory route for every message.
Project policy defines reporting hierarchy and permitted direct communication
separately. Responsibilities need not imply a permanently running model per role.

## Asynchronous by design

- Sending work does not wait for the recipient, a model response or completion.
- Extensions listen while models work or remain idle; models do not continuously
  consume inference just to listen.
- Busy agents receive queued notices at safe boundaries. Idle agents can be
  deliberately awakened without impersonating the owner.
- Offline recipients recover accepted work from durable state.
- Acceptance, notification publication, receipt, processing and accepted results
  are different facts. No exactly-once model or external-effect claim is made.
- Owner questions can remain pending while unrelated authorized work continues.

## Initial boundary

TypeScript, one local host, an existing authorized NATS broker, one canonical
project workspace and SQLite coordination database. Reuse the proven semantics
of the owner's NATS experiments, not their Rust implementation or Codex harness.
No Rust service, TIA MCP integration, universal delivery lifecycle, hidden reviewer
substrate, hosted service or multi-host coordination is included.

The host is responsible for credentials and process authorization. Manifold is
not an OS sandbox, authenticated multi-user service or correctness oracle.

## Development and use

`npm run check` reuses the installed Pi/TUI/typebox host SDK through ignored local
development links, then checks strict TypeScript and the 700-line file limit.
`npm test` runs deterministic checks; the live NATS test skips without its explicit
test endpoint. `MANIFOLD_TEST_NATS=nats://127.0.0.1:4222 npm test` opts into bounded
traffic on fresh random test subjects of that authorized broker. `npm run bench`
measures local WAL/FULL acceptance; it does not claim universal throughput.

A trusted adopter supplies `.pi/manifold/config.json` (see the non-secret example).
Load this Pi package normally, set the host environment references, and activate
with `--manifold-agent <declared-id>`. A host-only `--manifold-root <path>` can select
the manifest owner explicitly. No flag means no state/network startup. Escape or
`/manifold-pause` suppresses attention until `/manifold-resume`.

Organization is opt-in through a separate owner-authored
`.pi/manifold/teams.json` (see `examples/communication.teams.json`), selected by the
config `teams` field: `false` (the default) keeps communication only, `true` reads the
canonical file, and a string reads that in-root path; a selected but missing or
invalid file fails closed with `INVALID_REQUEST`. The
blueprint owns team templates, allowed task kinds, topologies, caps and role
permissions; changing it after activation fails closed until the project reconciles
its live teams/assignments. Without a blueprint, communication still works and all
organization mutations are denied. Organization operations are `org.status`,
`org.blueprint`, `org.teams`, `org.tasks`, `org.assignments`, `org.ready`, `org.launches`,
`team.create`, `team.scale`, `team.drain`, `team.retire`, `team.propose`,
`team.propose-change`, `team.launch`, `team.reconcile`, `task.create`,
`task.deps`, `feature.plan`, `dispatch`, `assign`, `report`, `finalize`, `complete`
and `fail`. They use stable request IDs,
exact phase order and bounded pages. `dispatch` and `team.propose-change` return
proposals; launch only happens through explicit `launch: true`, `team.launch` or
the operator path. Owner-approved launch profiles live in the blueprint; no peer
message can supply a profile, model, cwd, pane, tab or credential. The schema-v2 upgrade refuses to run while any Pi attempt is live;
unknown databases are never reset. Team creation is logical unless `launch: true`
or `team.launch` explicitly requests an owner-approved profile; nothing is spawned
implicitly. Load the separate `manifold-organizer` skill for staffing/lifecycle
conduct; it guides decisions and never grants permissions.

`org.assignments` reads bounded pages of the caller's assigned/received work
(the owner can inspect all), including exact IDs, current phase and derived
`nextAction`. Read before phase mutations; `wait` does not authorize a different
operation, and `none` means finished. Watchdog notices contain model-visible IDs,
defer while busy, and suppress superseded phase notices; they grant no authority.

The footer shows this session's broker state, identity, pending mail and pause
state. `/manifold` opens a read-only connection/route/history/teams/task-queue/ready-queue/launch inspector;
`/manifold <peer-id>` opens that peer's sent/received history. Select a message
for scrollable details; Escape goes back, Ctrl-C exits directly to chat, neither
ACKs nor pauses attention. Peer binding
registration is not proof that its process/model/broker is online. History is
paged in bounded windows, including empty peer-filtered windows with Next page.
The operator can reconcile an uncertain launch with
`/manifold-reconcile {"intent":"...","outcome":"success","observedName":"..."}`;
only the owner role may do this and the observed identity must map to exactly one
launch. Reload existing sessions to load extension changes (operator-activated sessions
must reactivate their identity after reload). A refused database now reports what differs
(`stored version 2 versus running 1`, or the stored project/root); a failed activation
keeps `status` diagnosable, refuses mutations, and self-heals on the next call once the
cause is repaired. A session that was killed leaves its attempt live, so the database
refuses a second binding or a schema upgrade until the operator runs
`/manifold-release <agentId> [reason]`: it ends exactly that agent's live attempt,
appends a `releases` audit row and is idempotent. It is operator-only, not a tool or peer
operation, never releases the currently bound agent, never touches other agents and
never expires anything automatically (no heartbeat or lease). The inspector reuses Pi's MIT-licensed
host TUI package as an optional host peer, not an extra installed runtime.

## Read next

New agents start with the
[Manifold onboarding skill](.pi/skills/manifold-onboard/SKILL.md), or invoke
`/skill:manifold-onboard` in a trusted Pi session rooted in this repository.
It carries the discussion's intent, actual preflight evidence and next-step boundaries.

1. [AGENTS.md](AGENTS.md): repository working rules and current authorization.
2. [Specification index](specs/README.md): status, decisions and reading order.
3. [Product and organization](specs/product.md): features, roles, hierarchy and authority.
4. [Runtime contract](specs/runtime.md): communication, persistence, sessions and recovery.
5. [Architecture](docs/architecture.md): component and source-of-truth boundaries.
6. [Acceptance](specs/acceptance.md): concrete verification scenarios and delivery slices.

Live session-termination verification, live watchdog timer/notice behavior and the
later feature loop remain targets, not established commands. A bounded live
launch and native-tool exchange passed; broader Herdr reliability, restore and
termination behavior are still unverified. The 3a organization core, 3b
planner/coordinator, 3c launch/reconcile, 3d watchdog, 3e pane provisioning, 3f
termination and communication tests do not establish owner feature acceptance.
