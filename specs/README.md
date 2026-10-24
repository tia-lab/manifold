# Manifold specification baseline

## Status and authority

This is a **draft for owner review**, not implementation approval or a claim of
working software. The README owns product scope; each specification owns its
contract; architecture explains composition; acceptance maps requirements to probes.
If documents conflict, resolve the conflict explicitly rather than choosing the
most permissive text. Project adoption cannot override its existing safety rules.

| Document | Owns |
| --- | --- |
| [product.md](product.md) | Roles, feature discussion, hierarchy, permissions and work ownership |
| [runtime.md](runtime.md) | Proposed v1 data, tool, asynchronous delivery and recovery contract |
| [architecture.md](../docs/architecture.md) | Component boundaries, deployment and repository organization |
| [acceptance.md](acceptance.md) | Requirement ledger, observable probes and incremental delivery |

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
| D3 | Exact supported Pi/Node runtime and SQLite driver | Open before implementation: inspect installed versions and compatibility; select one runtime, no speculative dual support |
| D4 | NATS client version/features and credential resolution | Open before implementation: inspect supported client and owner-provided connection mechanism; do not inspect secret values |
| D5 | Exact Herdr control interface and safe Pi session launch/restore | Open before automated staffing: inspect installed public interface; prove arguments, identity mapping and uncertain-launch recovery |
| D6 | Extension packaging/discovery and companion-skill distribution | Open before packaging: verify installed Pi package APIs; no manual per-project copy requirement assumed |
| D7 | Proposed v1 tool operations, state transitions and finite limits in runtime.md | Owner-review draft; freeze runtime schemas and exact defaults before coding |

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
