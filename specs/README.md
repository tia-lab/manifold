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
| [engineering.md](engineering.md) | Zod/types, semantic modules, size and performance |
| [structure.md](structure.md) | Full repository layout, including staged additions |
| [communication.md](communication.md) | Frozen first-slice schemas, limits and recovery |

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
| D5 | Exact Herdr control interface and safe Pi session launch/restore | Open before automated staffing: inspect installed public interface; prove arguments, identity mapping and uncertain-launch recovery |
| D6 | One npm/git Pi package: extension plus shared skill | Installed Pi docs/examples inspected. Runtime dependencies auto-install; Pi/TUI/typebox are host peers. Local development installs its own deps. |
| D7 | Slice-1 contract frozen in communication.md | status/peers/inbox/history/send/ack, bound identity and recovery only; later operations remain unavailable drafts. |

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
