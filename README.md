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
See [engineering](specs/engineering.md), [full layout](specs/structure.md) and the
[first-slice contract](specs/communication.md).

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

A trusted adopter supplies `.pi/manifold/manifest.json` (see the non-secret example).
Load this Pi package normally, set the host environment references, and activate
with `--manifold-agent <declared-id>`. A host-only `--manifold-root <path>` can select
the manifest owner explicitly. No flag means no state/network startup. Escape or
`/manifold-pause` suppresses attention until `/manifold-resume`.

The footer shows this session's broker state, identity, pending mail and pause
state. `/manifold` opens a read-only connection/route/history inspector;
`/manifold <peer-id>` opens that peer's sent/received history. Select a message
for scrollable details; Escape goes back, Ctrl-C exits directly to chat, neither
ACKs nor pauses attention. Peer binding
registration is not proof that its process/model/broker is online. History is
paged in bounded windows, including empty peer-filtered windows with Next page.
Reload existing sessions to load extension changes (operator-activated sessions
must reactivate their identity after reload). The inspector reuses Pi's MIT-licensed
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

Later feature/team/automated staffing requirements remain targets, not implemented
commands. Communication tests do not establish owner feature acceptance.
