# Manifold architecture

Status: slice 1 authorized; later components remain proposed. Normative behavior belongs in
[product](../specs/product.md) and [runtime](../specs/runtime.md).

## 1. Boundary

Manifold coordinates independent Pi processes in one trusted local project.
An extension loaded by each Pi instance binds a stable logical agent, receives
notifications, exposes communication/assignment tools and schedules safe attention.
Herdr supplies visible sessions and the chosen process-control path. An existing
authorized NATS broker carries signals. SQLite retains accepted coordination state.

No model is required to loop merely to listen. No permanent central LLM, new server,
Rust process, MCP transport, generic plugin framework or TIA lifecycle is required.
The small coordination core is TypeScript code used by each extension instance;
concurrent connections use the same canonical project database.

```text
                        Owner
                          |
                    Human-facing Pi
                          |
                    Feature-management Pi
                          |
                     Coordinator Pi
                          |
               Project-specific teams in Herdr

Each Pi: extension -> validated core -> shared SQLite
                           |                 ^
                           v                 |
                         NATS -> background reconciliation/notifications
```

The vertical diagram is a responsibility map, not a universal message relay route.
Reporting is a tree/forest constrained by project policy; permitted communication
is a separate directed graph. A permitted peer exchange need not pass through the
coordinator. Neither diagram grants source-write permission.

## 2. One owner per fact

| Fact | Authoritative owner | Non-authoritative view |
| --- | --- | --- |
| Feature meaning, requirements and acceptance | Versioned feature Markdown | Agent summaries, board snippets |
| Team/role/routing/creation policy | Validated project manifest revision | Skills, panes, message assertions |
| Accepted messages, receipts and retry results | SQLite transaction history | NATS notifications, Pi transcript |
| Assignments, execution attempts and claimed resources | SQLite coordination records | Coordinator memory, terminal status |
| Actual source bytes and project checks | Target repository and native evidence | Worker completion text |
| Running process/pane observation | Selected Herdr control path | Logical creation request |
| Actual owner input | Human-facing Pi input provenance | Forwarded peer text |

SQLite stores feature IDs and exact content references, not another editable copy
of the specification. Project manifests identify semantic roles; agents/attempts
are runtime identities. No UI owns a second scheduler state machine.

## 3. Proposed maintained source organization

The full maintained layout is in [specs/structure.md](../specs/structure.md).
Follow [specs/engineering.md](../specs/engineering.md): Zod/types in `src/types/`,
policy in `src/policy.ts`, SQLite in `src/storage/`, safe errors in `src/errors.ts`.
Later components below are plans, not empty files to create now.

```text
src/
  extension.ts       Pi registration, session events, tool/UI adaptation
  coordination.ts    Permission-checked domain operations and task transitions
  store.ts           SQLite schema, atomic mutations, idempotency and recovery
  transport.ts       NATS hints, outbox publication, reconnect and reconciliation
  sessions.ts        Agent/attempt binding, bounded wake-up and lifecycle cleanup
  herdr.ts           The selected pane/process-control integration
skills/
  manifold/SKILL.md   Shared usage; role instructions added only as needed
tests/               Behavior/recovery checks owned by the relevant contracts
```

Dependency direction: Pi/Herdr adapters call coordination; coordination uses store
and transport boundaries. Store does not depend on Pi, Herdr or an LLM. Transport
never authorizes assignments or creates message history from arbitrary publications.
Do not add interfaces/factories just to hide a single concrete implementation.

## 4. Installed project organization

```text
.pi/
  manifold/
    project.json                 tracked runtime config (inline or profile catalog)
    profiles/NAME.json           tracked editable clone profiles (catalog form)
    lock.json                    tracked generated pins for fetched use profiles
    cache/                       ignored content-addressed cache and rollback
    journal.json                 ignored transient operation journal
    operator.lock                ignored transient command lock
    state/manifold.sqlite        ignored durable runtime state (+ WAL/SHM)
    sessions/<agentId>/          ignored launcher-owned session transcripts
  skills/<project>/SKILL.md       tracked project-specific instructions
docs/project/
  README.md                      project context or existing equivalent
  features/<feature-id>.md        canonical product requirements/decisions
```

`.pi/manifold/project.json` is the only runtime configuration entry. Its inline
form holds the compact profile fields plus `projectId`; its catalog form holds
`projectId`, `active` and named `profiles`. `.pi/manifold/config.json` and
`.pi/manifold/teams.json` were removed and are never read; there is no fallback. See
[USAGE.md](../USAGE.md) for examples and command boundaries.

The common extension and shared Manifold skill should be distributable as one Pi
package. A local `.pi/extensions/manifold.ts` entry point is an alternative during
development, not a mandatory duplicated implementation. D6 in the
[decision register](../specs/README.md#decision-register) selects the exact mechanism.
Manifold's own `docs/` and `specs/` describe this product, not a user's feature backlog.

An adopting project can bind existing documentation paths rather than relocate them.
Resolve one canonical project root before opening state. Different panes, relative
working directories and symlink aliases must not create separate project identities.
Separate worktrees and multi-host shared databases are outside initial deployment.

## 5. Execution flows

**Feature discussion:** owner -> human-facing agent -> feature manager -> questions
or proposal -> human-facing agent -> owner. Persist correlation and pending status;
do not block unrelated authorized assignments while awaiting an answer.

**Assignment:** coordinator selects ready authorized work, validates role and resource
claims, records one assignment/attempt intent, then requests the selected process
control path if no suitable worker exists. Creation intent is not successful launch.

**Delivery:** validate and commit message plus notification intent -> publish hint ->
recipient reconciles durable inbox -> extension queues one attention notice -> model
reads through the tool -> explicit acknowledgment after processing.

**Result:** worker reports -> responsible coordinator reviews evidence/integration ->
decision and completion handshake -> resources released at a safe boundary -> feature
acceptance only when its project-defined acceptance and required owner decision hold.

## 6. Deployment and trust

One project database may have multiple cooperating local Pi writers. Atomic
transactions, unique keys, bounded lock contention and input-revision checks are
required. Event handlers and NATS clients are session resources; imports/discovery
must not start listeners, brokers, workers or model turns.

Filesystem owners and unrestricted tools can bypass application checks. Role policy
is not multi-tenant authentication, broker permissions are not an OS sandbox, and
shared history is not private merely because direct sends are restricted. Claim only
the routing/access rules actually implemented and tested.

No migration of existing experiment state is planned. A future schema change must
identify supported inputs, backup/recovery and incompatible versions before writes;
unknown databases fail explicitly instead of being silently reinitialized.
