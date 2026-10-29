# Manifold specification baseline

## Status and authority

The owner authorized specification updates and the first communication slice.
Later operations remain drafts. The README owns product scope; each specification owns its
contract; architecture explains composition; acceptance maps requirements to probes.
If documents conflict, resolve the conflict explicitly rather than choosing the
most permissive text. Project adoption cannot override its existing safety rules.

| Document | Owns |
| --- | --- |
| [product.md](product.md) | Roles, feature discussion, hierarchy, permissions and work ownership |
| [runtime.md](runtime.md) | Proposed v1 data, tool, asynchronous delivery and recovery contract |
| [architecture.md](../docs/architecture.md) | Component boundaries, deployment and repository organization |
| [acceptance.md](acceptance.md) | Requirement ledger, observable probes and incremental delivery |
| [acceptance-log.md](acceptance-log.md) | Post-2026-10-26 executed entries and evidence |
| [profile-composition.md](profile-composition.md) | Opt-in profile selection, merge/conflict rules, primary-global budgets and command guards |
| [engineering.md](engineering.md) | Zod/types, semantic modules, size and performance |
| [structure.md](structure.md) | Full repository layout, including staged additions |
| [communication.md](communication.md) | Frozen first-slice schemas, limits and recovery |
| [agent-ergonomics.md](agent-ergonomics.md) | Agent-facing help/now/diagnose/org.list/close, evidence objects, projection and notice triage |
| [issue-reporting.md](issue-reporting.md) | Optional file-backed agent issue reports: config, templates, dedupe, caps, no git |
| [manifold-overlay.md](manifold-overlay.md) | Overlay TUI shell: status, actions, keyboard, fallback, testable render |
| [team-rooms.md](team-rooms.md) | First-class durable team rooms: policy, storage, delivery, ACK, observers, plan |
| [policy-generations.md](policy-generations.md) | Schema v5 attempt generations, idle-live rebind, authority fence and rebind preflight |
| [launch-liveness.md](launch-liveness.md) | Detached Herdr launch, launch pump, uncertain recovery and schema-v6 attempt identity |

## Agreed product requirements

- Independent Pi sessions visible in Herdr, not mandatory temporary subagents.
- One human-facing agent, bidirectional feature discussion, feature organization
  and coordination of project-specific execution teams.
- Asynchronous communication backed by durable accepted state, with enforced
  hierarchy/routing/assignment boundaries and explicit failure handling.
- TypeScript implementation; shared extension/skills plus project-specific policy.
- Repository-owned feature documents and organization; ignored local runtime state.
- No initial TIA MCP integration, Rust service or generic factory lifecycle.

The precise operations, state vocabulary, proposed modules and limits below are
technical proposals implementing that scope. They are not represented as further
owner decisions. Changes to them must preserve the agreed requirements and be
recorded here when they materially affect interoperability or authority.

## Decision register

| ID | Decision | Status / next evidence |
| --- | --- | --- |
| D1 | TypeScript; local single-host; Core NATS plus SQLite; no mandatory daemon or MCP server | Baseline design; prove concurrent Pi-host access and recovery |
| D2 | Reuse communication semantics, not import the Rust crate or its Codex runner | Agreed direction; preserve applicable acceptance behavior |
| D3 | Node 24.x >=24.9; built-in node:sqlite; Pi 0.86.1 inspected | Bundled-jiti/SQLite 3.50.4 in-memory transaction/constraint probe passed; experimental warning retained. WAL/concurrency/native-tool acceptance required. No Bun support. |
| D4 | @nats-io/transport-node@3.4.0; Apache-2.0; host environment references | Public source/license/runtime inspected. Extension runtime dependency. None/token/creds-file auth. Authorized loopback broker probe and bounded three-Pi exchange passed; see acceptance ledger. Credential-bearing auth and sustained outage recovery remain untested. |
| D5 | Exact Herdr control interface and safe Pi session launch/restore | Herdr 0.9.0 CLI/schema inspected; owner-approved profile and launcher/reconcile path implemented. A live `small-squad` launch provisioned exact 2x2/x-of-y tabs, started five agents and bound distinct identities (slice 3g); Herdr names are 1-32 lowercase characters. Restore, uncertain-outcome recovery and termination remain pending. |
| D6 | One npm/git Pi package: extension plus shared skill | Installed Pi docs/examples inspected. Runtime dependencies auto-install; Pi/TUI/typebox are host peers. Local development installs its own deps. |
| D7 | Slice-1 contract frozen in communication.md | status/peers/inbox/history/send/ack, bound identity and recovery only; later operations remain unavailable drafts. |
| D8 | Layer-2 organization architecture (composable/evolving teams, topology, assignments) | Slice-3a organization core implemented under owner-approved defaults D8.1-D8.9: strict blueprint, additive schema v2, team lifecycle, topology guards, task/assignment/claim phase machine, permissions and bounded org reads. Slice 3b planner/coordinator implemented deterministically (D8.10-D8.12). Live test-4 organization probe recorded with residual worker schema errors; slice 3c launch execution/reconcile and slice 3d proactive watchdog implemented deterministically (D8.13-D8.19). Slice 3f session termination and launch identity binding are implemented deterministically (D8.24-D8.27). Schema v5 policy generations and the read-only rebind preflight are implemented deterministically (D8.28); detached launch observation and schema-v6 attempt recovery are implemented deterministically (D8.29). A bounded live small-squad launch, full assignment cycle and real NATS publication passed (slice 3g); scale page relabeling, live termination, watchdog timing and Occam remain pending. Organizer rules ship as a Manifold-owned agent-agnostic skill. |
| D8.10 | Planner decomposes a feature into an atomic task graph | Frozen 3b: `feature.plan` with 1..64 tasks using local refs, all-dependency readiness, task states pending/ready/assigned/done/failed/cancelled and completion-driven promotion of dependents. Requires `mayDispatch`. |
| D8.11 | Coordinator selects and dispatches ready authorized work | Frozen 3b: `dispatch` resolves task-kind to template, reuses an active team with capacity and a free assignee, records a matching draining team as retained evidence only (never new work), otherwise reuses/proposes one creation intent. Claims are acquired atomically with the assignment. Requires `mayDispatch` + `mayAssign`; a creation intent additionally requires `mayCreateTeam(template)`. |
| D8.12 | Scale and retire proposals are evidence-backed, not automatic | Frozen 3b: `team.propose-change` records `scale_proposed`/`drain_proposed`/`retire_proposed` evidence plus a read-only signal and never changes lifecycle. `mayScaleTeam`/`mayRetireTeam` are enforced. 3c adds launch execution but no automatic scale/retire decision. |
| D8.13 | Only owner-approved launch profiles can start an agent | Frozen 3c: optional blueprint `launchProfiles` with strict `kind/executable/model/cwd/arguments/pane/timeoutMs`; no peer-supplied profiles, no credentials, cwd inside the project, pane cwd checked, `pi` executable/kind enforced. |
| D8.14 | Creation execution is a durable intent/launch state machine | Frozen 3c: creation intent `proposed -> launch_requested -> reconciled (success/failed)` and per-member launches `requested -> launching -> launched/uncertain/failed`. Uncertain launches block blind duplication; owner-only `team.reconcile` maps an observed Herdr identity to exactly one launch row and ends the intent. |
| D8.15 | Launch execution stays bounded and test-isolated | Frozen 3c: `team.create`/`team.scale` opt in with `launch`; `team.launch` resumes proposed intents; `org.launches` is read-only. Scale respects caps/active state, retire requires no pending launches, and the storage layer uses an injected launcher so deterministic tests never spawn a real session. |
| D8.16 | Waiting is a durable, auto-derived expectation | Frozen 3d: assign/report/finalize/complete derive the next expectation and fulfill the prior one; closing accept fulfills completed; no separate expect op. |
| D8.17 | A watchdog pump wakes the waiting agent on fulfillment or overdue | Frozen 3d: one-second SQLite-only tick, no model turns, coalesced metadata-only owner notice. |
| D8.18 | Deadlines are blueprint-level per-phase, overridable per assignment | Frozen 3d: reported/finalized/completion_sent defaults plus bounded deadlineMs. |
| D8.19 | Watchdog needs no role gate and timeouts are never authority | Frozen 3d: any expectation owner is woken; no cancel/reassign/auto-ask. |
| D8.20 | Launches provision their own pane and tab, no pre-created panes | Implemented 3e: layout hint instead of a hard-coded pane; injectable PaneProvider. |
| D8.21 | Each tab holds at most a 2x2 grid, overflowing to x-of-y tabs | Implemented/live: exact 2x2; a fifth member uses `team-<name>-2-of-N`, page series `<name>-<x>-of-<y>`; scale renames existing pages (deterministic 4-to-5 test). |
| D8.22 | Agent names and tabs are team-scoped; leads use lead and lead-N | Implemented/live: unique meaningful team names; `team-<teamName>-<agentId>` within Herdr's 32 chars, leads `lead-<agentId>`; lead tab. |
| D8.23 | Provisioning records the created pane and fails closed | Implemented 3e: append-only pane record; definite pre-effect failure, no retry. |
| D8.24 | A launched Pi binds its identity, project root and session directory | Implemented 3f; path corrected: `--manifold-agent <agentId>`, `--manifold-root <root>` and `--session-dir <root>/.pi/manifold/sessions/<agentId>` come from the launch intent and store root; profile arguments can never override them. Adopting projects must ignore `.pi/manifold/sessions/`. |
| D8.25 | Termination closes only Manifold-provisioned panes and tabs | Implemented 3f: `provisioned_panes` is the only closure source; pinned, owner and other-team panes are never closed, and a shared tab closes only with its last owning team. |
| D8.26 | Termination is injectable, append-only recorded and idempotent | Implemented 3f: injected `SessionTerminator` (default `herdr pane close`/`tab close`), write-once closure fields, replay-safe, fail-closed with no false close record. |
| D8.27 | Termination happens only at the safe release boundary | Implemented 3f; revised by BUG-Q: `team.retire` requires draining, zero active assignments and no pending launches. It plans provisioned panes/tabs and live attempts in a decision transaction, closes them externally outside every write transaction, then revalidates and records retirement in one transaction, tolerating sessions that ended their own attempts and auditing every planned attempt. It refuses new or rebound attempts, shared panes and the caller's own attempt. |

D3-D7 are design/implementation checkpoints, not permission to install or start
anything. The documentation work is not blocked by an unselected driver. A first
runtime slice must not conceal unresolved choices behind guessed API calls.

## Evidence and reuse boundary

Read-only source references, inspected during the owner discussion:

- `/media/Development/AI/test-nats-com/experiment_2/README.md` and `RESULTS.md`:
  background inbox, immutable messages, role routing, tracked completion, retained
  native-agent experiment and explicit limits.
- `/media/Development/AI/test-nats-com/experiment_3/src/com_store.rs`, `listener.rs`,
  `peer_store.rs`, `tasks.rs`, `task_revisions.rs`: transactions, reconciliation,
  logical child creation and task/revision boundaries.
- `experiment_3/RESULTS.md`: idle controllers, review bottlenecks and incomplete
  matched runs; subsequent source fixes do not retroactively validate live results.
- Installed Pi reference:
  `/home/tia/.bun/install/global/node_modules/@earendil-works/pi-coding-agent/docs/extensions.md`,
  especially long-lived resource lifecycle and `sendMessage` versus `sendUserMessage`.

These paths are development evidence, not portable runtime paths. No proprietary
source has been copied into Manifold. Historical results are not Manifold tests,
and no throughput, learning, security-isolation or production-readiness claim is made.
TIA repositories are context only and are deliberately not linked into the v1 runtime.
