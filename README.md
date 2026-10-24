# Manifold

A small, project-specific coordination system for independent **Pi agents in
Herdr**, using **NATS and durable local state** for asynchronous cooperation.

## Status

**Documentation baseline; implementation has not started.** The owner authorized
these documents, not dependency installation, agent launches or implementation.
The specifications distinguish agreed product requirements from proposed technical
contracts and unresolved implementation decisions.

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

## Read next

1. [AGENTS.md](AGENTS.md): repository working rules and current authorization.
2. [Specification index](specs/README.md): status, decisions and reading order.
3. [Product and organization](specs/product.md): features, roles, hierarchy and authority.
4. [Runtime contract](specs/runtime.md): communication, persistence, sessions and recovery.
5. [Architecture](docs/architecture.md): component and source-of-truth boundaries.
6. [Acceptance](specs/acceptance.md): concrete verification scenarios and delivery slices.

These documents describe the target, not existing commands or working software.
