# Policy generations

## Decision

| ID | Decision |
| --- | --- |
| D8.28 | Schema v5 pins every attempt to a policy generation. Idle live attempts no longer block rebind; old-generation sessions keep reads/messages/ACKs but authority mutations fail `STALE_POLICY`. Active assignments, claims, launches and waiting expectations still block. Full immutable policy revisions for active-work rolling rebind are future work, not implied by v5. Schema v6 adds attempt process identity for reload adoption and dead-process recovery; see [launch-liveness.md](launch-liveness.md). |

## Contract

Schema v5 separates a running session's pinned policy from the project's active
policy generation:

- `metadata.policy_generation` advances atomically with a successful rebind.
- `attempts.policy_generation` records the generation at bind time.
- `policy_rebinds` records both generations alongside the policy, blueprint and
  limits digests and the boundary counts.
- New bindings read the active generation; existing bindings keep their pinned
  value.
- A rebind may run with idle live attempts, but every live bound agent must still
  be declared by the target policy.
- Active assignments, unreleased claims, pending or uncertain launches and waiting
  expectations still block the rebind. The target must also preserve active teams,
  retained tasks, unprocessed mail endpoints and required authority.
- Old-generation sessions may read, send messages, ACK and use room transport.
  Authority mutations (`team.*`, `room.grant/revoke`, `task.*`, `dispatch`,
  `assign/report/finalize/complete/fail`, `assignment.close`) fail closed with
  `STALE_POLICY` until the session restarts on the new generation.

This is a generation fence, not full revision pinning: an old session still uses
its in-memory policy for message permission. Rebind with active work needs
immutable policy snapshots and remains out of scope.

## Rebind preflight

`planPolicyRebind` reads metadata and the target digests, reports capacity
blockers and live attempts, then runs the normal rebind validation in a rolled-back
transaction. It never writes metadata, audit rows or attempts. The operator surface
is:

```text
/manifold rebind {"reason":"...","plan":true}
```

A normal rebind also runs this preflight first and refuses named blockers before
writing.

## Acceptance

Deterministic coverage lives in:

- `tests/policy-rebind.test.ts`: idle live rebind advances generation, the old
  binding still sends, the old binding's authority mutation fails
  `STALE_POLICY`, the new binding starts on the new generation, the audit records
  the transition, and an active assignment blocks the rebind with a plan blocker.
- `tests/team-migration-v3.test.ts`: v2 upgrades add generation columns to
  metadata, attempts and the retained rebind audit; a fresh database is v6.
- `tests/profile-commands.test.ts`: a rebind that would remove a live bound agent
  fails `CONFLICT` and rolls back the profile pointer, lock and journal.
- `tests/rebind-blueprint.test.ts` and `tests/policy-rebind.test.ts`: existing
  boundary, audit, topology, retained-work and idempotency checks remain green.

A bounded live probe on 2026-10-29 started one real Pi session under Herdr in a
`/tmp` disposable project, advanced generation 1 -> 2 with that attempt live, then
observed successful `status` and `send` plus `STALE_POLICY` from `task.create`.
The session used `extensions.manifold` inside Fabric, not a native `manifold` tool.

Limitations: the live probe used one idle agent, no active assignment and no
Manifold-managed launch. The generation fence does not enable rebind with active
assignments, and it does not replace the separate policy-snapshot and sharding
work needed for very large live fleets.
