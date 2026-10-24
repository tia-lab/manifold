# Acceptance ledger and delivery sequence

Status: **bounded live Main + two-Pi relay/offline/busy experiment passed**.
Full S1-S5 acceptance remains incomplete; the current run covers only the
communication and idle/busy attention portions detailed below.
Every implementation claim must name its scenario, command, inputs, observed result
and limitations. Historical NATS experiments do not satisfy Manifold acceptance.

## Requirement ledger

### Verified communication prerequisites (current)

- `npm run check`: strict TypeScript against installed Pi/typebox and all maintained
  files <=700 lines passed. The prior missing-peer/implicit-any errors are resolved
  by local ignored links to the existing host SDK, not duplicated runtime packages.
- `MANIFOLD_TEST_NATS=nats://127.0.0.1:4222 npm test`: **18 passed, 0 failed, 0
  skipped**, 539.795443 ms observed. Covers strict native schema, atomic storage,
  retries/ACK drain, post-commit metadata failure, corrupt receipts, unsafe paths,
  contention, native attention adapter and real NATS hint/flush/reconciliation.
- The final provider-schema adjustment was then checked with `npm run check` and
  `node --test tests/boundaries.test.ts`: all 5 affected cases passed. The provider
  schema is a derived object root; Zod enforces exact per-operation arguments.
- Native loading: `pi --offline --no-extensions --no-skills -e
  /media/Development/AI/manifold/src/extension.ts --help` exited 0 and registered
  both custom flags without starting a session/model. No current source diagnostics
  remained; LSP silent-on-clean limitations are distinct from the full tsc pass.
- `npm run bench`: 200 retained messages/samples; local send median 0.731383 ms,
  p95 1.479322 ms; idle reconciliation mean 0.11087908 ms. Hardware-local WAL/FULL
  observations, not throughput/power-loss guarantees. SQLite warning retained.
- Remaining unproven: live pause/switch/fork cases, broader notification-storm and
  cancellation coverage, broker-outage reconnection under sustained load,
  machine-power-loss effects and the later feature/assignment/staffing product.

### Live three-session communication probe (current run)

Owner authorized Main plus exactly two independent low-reasoning Pi sessions,
communication only, including a busy-recipient scenario. Fresh ignored root:
`.pi/manifold/experiments/communication-Q1g7ZA`; nonce
`a7ea6fdc-176e-46cb-b1f0-0475bbc06dfe`. Actual Main session
`01a16e87-b6f9-76f4-b883-32d1d371d356` in `w9:p1` is bound as human using
`/manifold-activate`; native status reports connected. New panes alpha `w9:p2`,
beta `w9:p3`; focus preserved. No existing Manifold agents were live.

Executed: native `herdr agent start` for `manifold-alpha-a7ea6f` and
`manifold-beta-a7ea6f`, openai-codex/gpt-6.1-sol, `--thinking low`, only
Manifold extension/tool. Three distinct Pi bindings observed. Main sent seq 1
before alpha launch; acceptance returned with all delivery timestamps null.
Alpha recovered/ACKed it through custom attention. After one bounded operator
protocol per participant, seq 2..4 completed alpha -> beta -> alpha -> human;
Main fetched/ACKed seq 4 through its actual native tool. No parent body relay.

Busy probe: `herdr agent wait manifold-alpha-a7ea6f --until working` observed
alpha working at 1792858752692; seq 5 was accepted at 1792858752866 while alpha
produced a bounded arithmetic list. Pane evidence shows `ARITHMETIC_DONE`, then
custom notice revision 5, native inbox fetch, reply and exact ACK. Idle beta
independently handled seq 6. Main's real tool was busy from 1792858752883 to
1792858772887; both replies seq 7/8 were published and observed inside that
interval and remained unprocessed. Native Main status: pending=2,
pendingRevision=8, announcedRevision=0, not paused. After Main settled, one actual
custom revision-8 notice woke Main; native status then reported announcedRevision=8.
Main fetched both bodies through its bound tool and ACKed them explicitly with
`main-beta-busy-ack` and `main-alpha-busy-ack`. After a bounded three-second check,
pending=0, pendingRevision=0, announcedRevision=8, transport connected; both
worker agents were idle. No polling inference or manual reply relay was used.

Read-only `node scripts/experiment.ts inspect <root>` and Herdr pane snapshots
are retained in ignored `<root>/relay-busy-evidence.txt`; final durable snapshot
is `<root>/final-state.json`. Executed `node --input-type=module -e <assertions>
<root>` against that snapshot: PASS for exact eight-message route/nonce/order,
eight publication/observation/processing timestamps, 17 operation receipts, three
distinct real Pi session IDs, both Main replies arriving during its tool and both
Main ACKs after the tool. All eight rows processed; no pending mail. Git ignore
checks passed for both evidence files; runtime databases remain in the ignored run.
Alpha initially made one invalid
schema request, safely rejected; it recovered without code changes. Its first
generic offline ACK preceded protocol setup; later protocol ACK adds a second
distinct receipt for that same row, not a second message. No coding assignments,
extra agents, broker changes or source edits during traffic. Publication and
processing are separate observed facts; SQLite reconciliation can observe a row
before its recorded publication, so this is not proof of exclusively hint-driven
delivery. Only documentation was updated; no implementation fixes were needed.
Pause/switch/fork, exactly-once effects and full S3 remain unproven.

### Actual communication experiment intent (historical handoff)

The owner subsequently requested the two participants also communicate with the
actual Main Pi session and explicitly required **low reasoning** for both. The
new isolated root is `.pi/manifold/experiments/communication-qCiMSZ`, project
`experiment_2c699576-1059-4a03-86ea-c17bc3315bff`; identities human (Main), alpha,
beta, maximum three bindings. Two existing right-hand experiment panes are
`w5:p0` and `w5:p11`; caller moved to `w5:pV`. New native names are
`manifold-alpha-2c6995` and `manifold-beta-2c6995`; only the actual manifold tool is
enabled. Both use the observed host model openai-codex/gpt-6.1-sol, thinking low.
Main operator activation is implemented and focused type/adapter checks passed;
Main must reload the local extension and bind itself, never be impersonated by
a standalone script. Launch readiness, message exchange and acceptance remain
separate facts. No results are claimed until observed.

Owner instruction: finish the communication path, then launch the experiment.
Earlier validation-agent assignments were explicitly the wrong experiment and were
stopped; those agents/panes were absent on subsequent Herdr reconciliation. Their
launch/working status is not accepted as communication evidence.

- Isolated ignored root: `.pi/manifold/experiments/communication-4Qg6mA`.
- Project `experiment_3402ac9e-4a96-4b20-80dd-cb67d2da9c7c`;
  test nonce `3402ac9e-4a96-4b20-80dd-cb67d2da9c7c`.
- Exactly two new native Pi sessions: `manifold-alpha-3402ac` (human) and
  `manifold-beta-3402ac` (worker), same current repo cwd, same explicit experiment
  root and existing loopback broker. Parent source is frozen during the exchange.
- Explicit communication-only profile: `--no-extensions --no-skills -e
  <repo>/src/extension.ts --skill <repo>/skills/manifold/SKILL.md --tools manifold`,
  operator-approved project trust for this verified repo, host-only identity/root,
  and the current public provider/model. This intentionally loads only Manifold,
  not Fabric/subagent/coding tools; it is not an execution-mode fallback after a
  failed governed workflow. No global settings/trust store changes.
- Alpha receives one initial operator instruction to send PING while beta is
  offline. Only after durable acceptance is observed is beta started. Beta must
  wake from actual custom inbox attention, fetch via native tool, send PONG and
  ACK PING. Alpha must automatically wake, fetch PONG and ACK it. No parent relay,
  terminal-injected peer body, implementation assignment, polling inference or
  synchronous child-response simulation is allowed.
- Success requires two immutable message rows with the exact nonce, four durable
  send/ACK receipts and two distinct real Pi bindings, plus native custom-message/
  tool evidence. NATS publication/SQLite recovery/model processing are reported as
  separate observed facts. Presence/ready/working alone is not a pass.
- Pane/process IDs and actual outcomes are pending; uncertain launch or auth/model
  failure is inspected on the original session, not replaced or blindly retried.

### Initial implementation checkpoint (historical)

- Executed: `npm install --ignore-scripts --no-audit --no-fund
  --registry=https://registry.npmjs.org` succeeded, adding 9 packages. No install
  lifecycle scripts, broker startup, or schema/model execution was implied.
- Earlier isolated bundled-jiti/SQLite probe passed commit/rollback/constraints on
  Node 24.9.0 / SQLite 3.50.4; experimental warning retained. Not a Pi/NATS test.
- Docker metadata and `ss -ltn` found `mathilde-nats-dev`, `nats:2.10-alpine`,
  reported Up 4 months; loopback 4222/8222 listeners observed. No configuration,
  credential, log inspection or broker connection occurred during discovery.
- Pending: host Pi/typebox development type resolution, deterministic suite,
  benchmark, actual hint delivery/recovery and real Pi integration. No passing
  runtime result is inferred from the initial source or from agent readiness.

### Mistaken validation-agent intents (stopped, historical)

Exactly two independent Pi sessions in caller workspace/tab `w5` / `w5:t8`, split
from caller pane `w5:pT`, preserving focus and unrelated existing pane `w5:pV`.
Native Herdr Pi profile; current public provider/model
`openai-codex/gpt-6.1-sol`, medium thinking, offline startup checks. No subdelegation.
This is operator validation, not proof of implemented Manifold automated staffing.

| Intent / name | Scope | Launch state |
| --- | --- | --- |
| validation-storage-1 / manifold-storage-check | Read-only source; own temp fixtures; schema, durable messaging/retry/limits/recovery, peer-type diagnostics | Pi detected idle/interactive-ready in `w5:pX`, terminal `term_65e967dbd1cdad6`; tests not yet submitted |
| validation-nats-1 / manifold-nats-check | Read-only source; own temp fixtures; actual client/pump traffic only on a fresh random test project namespace at 127.0.0.1:4222 | Pi detected idle/interactive-ready in `w5:pY`, terminal `term_65e967dbf21dbd7`; tests not yet submitted |

Do not read secrets, change auth, inspect other subjects, use JetStream, restart the
shared broker, or mutate existing projects/databases. An auth failure blocks the
live test; do not guess credentials. Parent is the sole repository writer and will
not alter source during these probes. Workers report exact commands, source hashes,
observed outcomes and limitations; failed/uncertain launch is reconciled, not retried
blindly. Both tests may fail on the unfinished implementation; report, do not mask.

| ID | Required behavior | Contract | Smallest meaningful probe |
| --- | --- | --- | --- |
| A01 | One owner conversation, bidirectional feature discussion | P2, P4 | Feature agent asks through human-facing agent; actual answer updates the referenced feature; unrelated task continues |
| A02 | Independent asynchronous agents | P1, R5 | Two Pi processes continue separate work while one recipient is offline/busy; sending returns without waiting for it |
| A03 | Project-specific hierarchy and directed routing | P3 | Allow configured peer route; reject reverse/foreign-team route and unauthorized creation before persistence |
| A04 | Durable acceptance and duplicate safety | R2-R4 | Interrupt after commit/before publish; restart and inspect one message/result; conflicting identical-ID reuse rejects |
| A05 | Truthful receipt/processing distinctions | R4 | Publish without recipient, receive without ACK, read without ACK, then explicit ACK; none alone completes a task |
| A06 | Safe Pi attention | R5, R7 | Idle custom wake, busy follow-up, manual pause, notification burst and session switch; no peer-as-user message or repeat storm |
| A07 | Logical identity and process ownership | R1, R7 | Reject double binding; reuse stable identity after reconciled restart; uncertain launch does not create duplicate live Pi |
| A08 | Backlog larger than staff | P5-P6 | Multiple features, bounded workers; ready dependencies dispatch, unresolved owner question blocks only affected scope |
| A09 | Atomic ownership/non-overlap | P6, R6 | Concurrent assigners request overlapping files/ancestor scopes/shared resource; only one claim succeeds |
| A10 | Durable hierarchy and failed-run termination | P7, R6 | Parent/child restart during report/final/complete; exact retries do not duplicate phases; child failure resolves parent explicitly |
| A11 | Feature freshness and real authority | P4-P5, R3 | Changed feature digest and forged peer approval cannot inherit authority or apply stale work |
| A12 | Evidence-backed integration and acceptance | P5, P7 | Worker reports done but required check fails; feature stays non-done until project acceptance holds |
| A13 | Finite queues and graceful degradation | R4, R8 | Broker unavailable, full inbox, locked/read-only/full database; explicit outcomes, no lost accepted content and viable closure |
| A14 | Repository-local ownership and privacy | Architecture sections 2/4/6, R8 | Two panes and symlink aliases resolve one state owner; separate project denied; runtime state/credentials absent from tracked artifacts |
| A15 | No unintended startup or cleanup effects | R7 | Package discovery does not connect/launch; shutdown twice cleans owned resources without killing broker/unrelated panes |

P/R references resolve to [product.md](product.md) and [runtime.md](runtime.md).
Implementation may add necessary edge cases; it cannot delete a requirement merely
because the first candidate does not support it.

## Direct behavioral scenarios

### S1. The owner discussion loop

Create two candidate features. One needs an owner decision. Feature management
records a correlated question; the human-facing agent presents it and stays usable.
The coordinator advances only the other feature's authorized independent work.
Record the owner's actual response, update the first feature, and reject the old
content reference. A worker's text claiming approval must not produce the same effect.
Observe real Pi input/tool results, not just a mocked successful function return.

### S2. Delivery without recipient availability

Use real separate local processes and an authorized disposable local NATS test
instance only when launches are approved. Send to an offline recipient and retain
accepted state. Start it, recover the message, read without ACK, disconnect and
reconnect. ACK explicitly; verify one durable message and truthful publication,
observation and processing records. Repeat with broker loss and duplicate hints.
No test may describe SQLite recovery as delivery through an unavailable broker.

### S3. Model-attention boundaries

Exercise an idle Pi agent, a busy tool-using agent and a manually paused agent.
Burst repeated hints for the same pending mail. Verify coalescing, bounded work,
no polling model turns, no `sendUserMessage` for peer content and no forced resume.
Fetch bodies through the native tool. Test session switch/fork/reload and cleanup
without delivering to the wrong logical identity. Record actual observed model
behavior separately from deterministic event-adapter tests.

### S4. Ownership, stale attempts and hierarchy

Race two assignments against one worker and overlapping resources. Validate that
only the permitted assignment/claims are accepted. Interrupt the worker after
an externally visible effect but before its report. Show that reconciliation
does not blindly replay the effect or reassign its write scope while an old writer
may remain alive. Exercise nested report/final/complete plus failure/cancellation;
read retained effects rather than treating timeout as proof of no effect.

### S5. Resource/error boundaries

Inject storage lock/failure and interruption at transaction/publication/launch
boundaries. Reject oversized/unknown-field requests before acceptance. Fill the
allowed queue and show an explicit drain/closure path. Preserve credentials by
using test-only placeholders and checking redacted diagnostics. Process crashes
do not prove machine power-loss durability or exactly-once LLM execution.

## Proposed incremental delivery

| Slice | Complete outcome before expansion |
| --- | --- |
| 0 — documentation | Agree scope/contracts; record unresolved technical choices; no code or services |
| 1 — durable communication | Resolve runtime/client choices; strict binding/policy, SQLite acceptance, NATS hints/recovery, minimal Pi tool; deterministic and real-process checks |
| 2 — Pi lifecycle | Background listener, idle/busy/paused attention, identity rebind and cleanup; direct two-Pi behavioral proof |
| 3 — organized teamwork | Manifest teams/hierarchy, assignments, safe worker creation/reuse, conflict claims and completion/failure handshake |
| 4 — feature loop | Canonical feature references, owner discussion, ordering/dependencies, bounded ready-work selection and integration acceptance |

Slices are dependency order, not permission to silently omit later agreed behavior.
Do not create fake feature/coordinator agents just to demonstrate messaging early.
The owner authorizes implementation scope; routine fixes inside an authorized slice
need no repeated ceremonial approval. Scope expansion and real safety boundaries do.

## Documentation-baseline checks

- D01: README, agent contract, architecture and specifications exist and agree on
  TypeScript, local asynchronous Pi/Herdr, durable NATS/SQLite communication and no TIA.
- D02: Every local Markdown link resolves; proposed module/project layouts are
  clearly labeled and not represented as existing executable files.
- D03: Product responsibilities, discussion loop, hierarchy versus routing, authority,
  source-of-truth ownership, recovery and acceptance have concrete coverage above.
- D04: Technical unknowns are explicit; no implementation/test/release success is
  inferred from drafting documents.
- D05: Git changes are documentation-only; no dependencies, credentials, runtime
  databases, code, service activation or changes to reference repositories.

Record the actual baseline check outcome in the handoff, not as a fabricated runtime
test result. Once implementation exists, retain native commands/results in the
project's chosen test/evidence workflow rather than introducing another governance
database or compulsory document sequence.
