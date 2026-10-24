---
name: manifold-onboard
description: "Onboard or resume an implementation agent in Manifold: recover the owner intent, asynchronous Pi/Herdr architecture, canonical specs, partial preflight evidence, boundaries and next minimal slice. Use before continuing this repository with a fresh agent."
---

# Manifold — fresh-agent onboarding

This is a continuation guide, not an implementation, permission grant or substitute
for current source. Paths below are relative to this skill's directory. Read the
linked documents; do not infer current state solely from this historical handoff.

## 1. Enter the correct project

The owner's repository is `/home/tia/_DEV/AI/manifold`, observed resolving to
`/media/Development/AI/manifold`. Verify the current root and Git changes first;
preserve owner edits and do not create/switch/reset branches or commit/push.

Read in order:

1. [AGENTS.md](../../../AGENTS.md) and [README.md](../../../README.md).
2. [Specification index and decisions](../../../specs/README.md).
3. [Product/organization](../../../specs/product.md) and
   [runtime contract](../../../specs/runtime.md).
4. [Architecture](../../../docs/architecture.md) and
   [acceptance ledger](../../../specs/acceptance.md).

Their detailed requirements are canonical; this skill only carries orientation and
the handoff checkpoint. Resolve contradictions against actual owner instructions.

## 2. Understand what the owner actually wants

The owner already developed substantial communication and engineering systems.
Do not restart a generic software-factory survey or replace that work with another
framework. The chosen direction is a small TypeScript Pi extension plus shared
skills and project-specific organization/skills, with independent visible Pi
sessions in Herdr and the semantics of the owner's NATS communication experiments.

Three control responsibilities are distinct: human-facing interaction, feature
management and coordination. The owner normally speaks only to the human-facing
agent. Feature management asks questions and revises proposals through that agent;
this is a continuing two-way conversation, not silent autonomous product design.
The coordinator selects ready, authorized work and staffs project-specific teams.
Responsibilities are not a mandated number of continuously reasoning models.

Team/reporting hierarchy and allowed communication are separate. Enforce directed
routes, assignment/creation permissions and scoped ownership in code. Do not relay
every technical exchange through the top agent. Peer messages cannot change roles,
expand scope, choose executables or impersonate owner approval.

The owner explicitly wants **minimal, clean code**: smallest complete behavior,
clear data ownership, standard facilities, no speculative abstractions, duplicated
state, empty scaffolding or mandatory planning ceremony. Routine work inside an
authorized slice should not trigger repeated permission requests.

## 3. Preserve genuine asynchrony

- Sending commits accepted work and returns; it does not wait for another model,
  acknowledgment or result. Offline/busy recipients must be supported.
- A background extension listens while its model works or is idle. Listening is
  not a continuous model loop, round-robin prompting or synchronous child call.
- SQLite owns durable messages, receipts and coordination state. NATS carries
  notifications; missed hints recover through reconciliation. NATS alone is not
  the durability mechanism, and Cloudflare Durable Objects are not required.
- Validate and commit content plus recoverable notification intent before acceptance
  or publication. Identical retry IDs reuse results; conflicting input rejects.
- Acceptance, publication, observation, processing, assignment completion and feature
  acceptance are different facts. No exactly-once model/external-effect claim.
- Idle agents may receive custom Pi attention; busy agents get safe queued delivery.
  Preserve manual pause/cancellation, coalesce notices and never inject peer bodies
  as human messages. Bodies are fetched through the native tool.
- Pending owner questions block affected work only; unrelated authorized work can
  continue. Parallelism does not permit overlapping source writes.

The installed Pi docs describe `sendMessage` with `triggerTurn` and `followUp`,
distinct from `sendUserMessage`. This is documented API support, not proof of a
working Manifold listener or successful end-to-end agent execution.

## 4. Keep the initial boundary small

One trusted local host, one canonical project database, Core NATS and TypeScript.
Herdr owns the selected pane/process-control path; do not introduce another agent
supervisor. No initial Rust runtime, TIA MCP integration, hidden per-message review
controllers, hosted service, multi-host coordination or generic factory lifecycle.

Feature Markdown owns intended behavior and acceptance. The project manifest owns
organization/permissions. SQLite owns runtime messages, assignments and status.
Skills guide conduct; they neither enforce permissions nor prove correct reasoning.
See architecture for the proposed package/project layout; none of those runtime
modules or manifests exists merely because a documentation tree lists them.

The owner's research sources are under `/media/Development/AI/test-nats-com`.
The specification index identifies the exact experiment/source references. Read
applicable source-repository contracts before inspection. Reuse their communication
semantics, not their Rust/Codex implementation. Never run their launchers, inspect
credentials or mutate retained state. Their historical tests are not Manifold tests.
`tia-mcp-rs` and `tia-agent-framework-tana` informed discussion but are not dependencies;
do not import their governance, model routing, approval machinery or code into v1.

## 5. Handoff checkpoint — revalidate only what matters

At preparation, Git contained README, AGENTS, architecture and four specification
documents; no runtime source, package manifest, installed project dependencies,
database, extension implementation or tests. This onboarding skill was added next.
Check for later work before relying on that snapshot.

Observed read-only preflight on this host:

| Item | Actual evidence / limitation |
| --- | --- |
| Node | `v24.9.0`; an in-memory `node:sqlite` create/insert/select/close probe succeeded; experimental-feature warning was emitted |
| Bun | `1.2.22` observed; not selected as the supported runtime |
| Herdr | `0.9.0`; public help inspected, no session/pane/agent launched |
| Pi | Executable resolved to the installed bundle; exact package version and SQLite-in-Pi compatibility remain unverified |
| NATS | Client/runtime/credential-resolution decision remains open; no broker contacted or started and no transport verified |
| Documentation | Initial seven files and 23 local links were checked before adding this skill; runtime acceptance A01-A15 remains unexecuted |

The dependency search tried package-metadata resolution and did not identify a NATS
client. Some packages hide metadata through exports: **do not infer that the client
is definitely absent**. No install was performed. Choose/check the maintained client
and supported runtime rather than implementing a custom NATS protocol to avoid it.

One `ctx_execute_file` read of installed Pi package metadata was denied because that
tool still reported the old ELLIOT workspace root. This did **not** establish that
Manifold was inaccessible. Repository file operations and `ctx_batch_execute` with
an explicit Manifold `cwd` worked, including the onboarding inventory. Do not repeat
the earlier blanket claim that the owner must reopen Pi before any work is possible.
Use supported project-root options. Never retry a denied file through a different
execution tool; fix host rooting/allow rules if a needed target remains denied.

## 6. Continue from the live assignment

The owner requested proceeding with minimal clean work, then asked for this handoff
for another agent. The preflight was incomplete and no source code was written.
Receiving this skill alone does not authorize a whole-project build. Follow the new
agent's actual owner assignment and keep the authorization checkpoint current.
Installs, broker startup/configuration, paid model calls, worker/pane launches and
deployment were not authorized by the preflight and still require explicit scope.

Next useful work, when assigned:

1. Finish only the decision-changing preflight: supported Pi/Node/SQLite combination,
   maintained NATS client and host credential mechanism; later Herdr staffing and
   packaging decisions have their own checkpoints. Never inspect secret values.
2. Resolve the affected D3-D7 entries, and freeze the exact schema/limits for the
   first implemented operations. Do not guess SDK methods or build the whole manifest
   system merely because a future field appears in the draft specification.
3. Deliver the smallest working durable communication slice: identity/policy,
   send/inbox/ack, recovery and a minimal native tool. Extend to safe Pi attention
   and actual independent sessions as authorized. No fake transport or success stubs.
4. Run narrow deterministic/recovery checks before real local-process/agent probes.
   Keep unrun NATS, Pi and model checks explicitly pending; a build is not acceptance.
5. Update the existing acceptance ledger and concise current status with commands,
   outcomes and remaining gaps. Do not introduce a second governance/task database.

Do not restart the factory research, activate TIA, implement feature management
before load-bearing communication, copy old experimental state or silently weaken
durability to produce a shorter diff. Report the next bounded outcome and any real
permission/dependency blocker; avoid more framework planning for its own sake.
