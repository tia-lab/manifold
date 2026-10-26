---
name: manifold-onboard
description: "Onboard or resume an implementation agent in Manifold: recover the owner intent, the implemented TypeScript/Pi/NATS/Herdr architecture, the config.json/teams.json contract, canonical specs, verified-versus-unverified boundaries and the next minimal slice. Use before continuing this repository with a fresh agent."
---

# Manifold — agent onboarding and resume

This is a continuation guide, not an implementation, a permission grant or a
substitute for current source. Paths below are relative to this skill's directory.
Read the linked documents and the actual files; do not infer current state solely
from this historical handoff.

## 1. Enter the correct project

The owner's repository is `/home/tia/_DEV/AI/manifold`, observed resolving to
`/media/Development/AI/manifold`. Verify the current root and Git state first;
preserve owner edits and do not create/switch/reset branches or commit/push
without permission.

Read in order:

1. [AGENTS.md](../../../AGENTS.md) and [README.md](../../../README.md).
2. [Specification index and decisions](../../../specs/README.md).
3. [Product/organization](../../../specs/product.md) and
   [runtime contract](../../../specs/runtime.md).
4. [Architecture](../../../docs/architecture.md) and
   [acceptance ledger](../../../specs/acceptance.md).

Their detailed requirements are canonical; this skill only carries orientation and
the handoff checkpoint. Resolve contradictions against actual owner instructions.

## 2. What Manifold is now

Manifold is an implemented TypeScript Pi extension (plus shared skills) for durable,
asynchronous cooperation between independent Pi sessions in Herdr. It is no longer
a preflight or a draft: runtime source, schemas, storage, tests and examples exist.

- Identity and routing come from `.pi/manifold/config.json` (previously
  `manifest.json`): roles, directed `sendTo` routes, the declared team catalog
  (`teamIds`), agents and the NATS connection reference.
- Team management is opt-in through `.pi/manifold/teams.json` (previously
  `blueprint.json`): team templates, topologies, task kinds, caps, permissions,
  launch profiles and deadlines.
- The config `teams` field selects the mode: `false` (default) = communication
  only; `true` = load `teams.json`; a string = load that in-root path. A selected
  but missing or invalid file fails closed with `INVALID_REQUEST`.
- SQLite owns durable messages, receipts, teams, tasks, assignments, phases, claims
  and launches. NATS carries notifications; missed hints recover through
  reconciliation. NATS is not the durability mechanism.
- Herdr is the selected pane/process-control path for launches and termination.
  Pi supplies the SDK and TUI peers through local development links.

## 3. What is implemented and verified

`npm run check` (strict TypeScript plus the 700-line limit) gates, and `npm test`
covers, the deterministic behavior:

- Communication: send/inbox/ack/history, retries/recovery, directed routing,
  bounded pages, exact ACK semantics, footer status and the read-only inspector.
- Organization: team lifecycle, topology guards (sequential/mesh/hub/relay),
  task dependencies, the assignment phase machine, path/shared-resource claims,
  schema-v2 additive migration and stale-digest refusal.
- Planner/coordinator: `feature.plan` task graphs, `dispatch` with team reuse,
  atomic claims, creation intents and `team.propose-change`.
- Launch: owner-approved `launchProfiles`, `team.create`/`team.scale` with
  `launch: true`, `team.launch`, `team.reconcile` and uncertain-launch blocking.
- Watchdog: durable per-phase expectations, coalesced owner notices, pause/resume.
- Pane provisioning: exact 2x2 geometry, x-of-y tabs, workspace pinning.
- Termination: `team.retire` closes only Manifold-provisioned panes/tabs.

Live evidence exists for a three-session communication relay and a bounded
two-session launch/native-tool exchange. Live session termination, live watchdog
timers and owner feature acceptance remain unverified. No exactly-once
model/external-effect claim is made.

## 4. Boundaries that still hold

- One trusted local host, one canonical project database, Core NATS, TypeScript.
  No Rust runtime, TIA MCP integration, hidden reviewer substrate, hosted service
  or multi-host coordination.
- Credentials stay outside tracked manifests, messages and databases. Never read or
  print secrets; redact connection diagnostics.
- No broker startup/restart, service changes, deployment or package installation
  without owner authorization.
- The owner's research sources under `/media/Development/AI/test-nats-com` are
  read-only evidence; never run their launchers or mutate their state.
- Skills guide conduct; they do not enforce permissions or prove compliance.

## 5. Current naming and layout

- `src/policy.ts` loads config; `src/teams-blueprint.ts` loads and resolves teams;
  `src/storage/` owns SQLite; `src/herdr.ts` owns launches; `src/panes.ts` owns
  provisioning; `src/watchdog.ts` owns expectations; `src/inspector.ts` owns the
  TUI; `src/extension.ts` is the Pi entry point.
- `examples/` holds four organized, schema-validated examples
  (01-communication-only, 02-engineering-workflow, 03-research-mesh,
  04-sequential-pipeline) plus an index README. `examples/communication.config.json`
  and `examples/communication.teams.json` are shared test fixtures — do not delete
  or rename them without updating the four references in tests and
  `scripts/experiment.ts`.
- Config and teams files were renamed from `manifest.json`/`blueprint.json`; the
  `Blueprint*` identifiers became `TeamsBlueprint*` in `src/teams-blueprint.ts`.
  The `org.blueprint` tool op (teams-config summary) is still named
  `org.blueprint` because `org.teams` is the paged team-list op.

## 6. Continue from the live assignment

Do not restart the factory research or re-implement what is already tested. Read
the current source and tests, then take the smallest bounded slice the owner
assigns. Before any mutation, read `org.assignments` and copy exact IDs; obey the
phase and `nextAction`. Report actual commands, outcomes and limitations; label
evidence as source-inspected, proposed, executed or untested. A build is not
behavioral acceptance. Update `specs/acceptance.md` with new evidence and keep
every file at or under 700 lines.

Known open items (do not assume they are done): the `org.blueprint` op rename
decision, live session-termination verification, live watchdog timers, and owner
feature acceptance. Nothing is committed or deployed until the owner says so.
