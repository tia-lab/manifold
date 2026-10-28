# Agent ergonomics and tool-call contract

Status: **implemented** (owner-ordered slice; non-breaking aliases). The normative
request schema remains `src/types/protocol.ts`; this document records the
ergonomics decisions and their accepted behaviour.

## Ordered scope

1. The fail-closed configuration error names `/manifold init`.
2. A command-level test covers the `init` verb (not only `initProject()`).
3. `help` returns the authoritative field list and a scaffolded example per op.
4. `evidence` accepts the result object, not only a JSON string.
5. Wake notices carry a bounded summary (count and senders, never bodies).
6. `now` returns identity, assignments with `nextAction`, deadlines and pending mail.
7. List reads accept `fields` to project items.
8. `diagnose` is a read-only blocker report; it works without activation.
9. Static examples stay minimal (the tool description had only three).
10. Aliases: `org.list`, `assignment.close`; `task.create` already accepted `deps`.
11. No tool split; `send`/`ack`, `report`/`finalize` and the team lifecycle stay separate.
12. `dispatch` and `assign` stay separate (see Decisions).
13. No namespace rename: it would be breaking and was not ordered.

## Added operations

| Op | Contract | Notes |
| --- | --- | --- |
| `help {for?}` | One op: `{op, required, fields, example}`; no `for`: `{ops}` | Generated from `RequestSchema` with `z.toJSONSchema`; unknown op is `INVALID_REQUEST`. No binding required. |
| `now` | `{whoami, assignments, next, pending}` | Assignments use the same view (with `nextAction`) as `org.assignments`, bounded to 20. |
| `diagnose` | `{root, config, legacyFiles, database, broker, session}` | Read-only; no Store write, no network. Tool path works before activation. |
| `org.list {kind, after?, limit?, assignment?, fields?}` | The paged read for `teams`, `tasks`, `assignments`, `phases`, `ready`, `launches` | `assignment` is required for `phases`; old verbs remain and return identical items. |
| `assignment.close {requestId, assignment, outcome, evidence?, reason?}` | `completed` requires `evidence` and maps to `complete`; `failed` requires `reason` and maps to `fail` | Result reports the mapped op (`complete` or `fail`). |

## Decisions

- **Evidence is canonicalized once.** `Store.execute` stringifies an object before
  idempotency recording and phase writes. A string keeps its exact bytes. Arrays,
  primitives and double-encoded strings remain invalid.
- **Projection is presentation only.** `fields` selects keys from returned items; it
  never changes storage, acknowledgment, or `nextAction`.
- **The wake notice is triage data, not a body channel.** It contains the pending
  count and up to three senders. Message `kind` is currently always `note`, so no
  kind list is fabricated. A failed summary read still sends the revision notice.
- **`dispatch` and `assign` are not merged.** `dispatch` requires `mayDispatch`,
  resolves the template and selects a team; `assign` requires `mayAssign` and an
  explicit `team`. Their authority and state transitions are not identical.
- **No tool split.** One tool keeps one binding check, one schema family and one
  permission boundary.

## Acceptance

`tests/agent-ergonomics.test.ts` covers help (all ops + one op), object evidence
(stored canonical JSON), both close outcomes with the required payload guards,
`org.list` equivalence and kind guards, `now`, `fields`, `diagnose`, the
missing-config pointer, the single registered command, and the `init` verb.
`tests/boundaries.test.ts` asserts the wake notice summary. `tests/docs-coverage.test.ts`
requires every request op in USAGE and the skill.
