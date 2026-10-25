# Acceptance ledger and delivery sequence

Status: **bounded live Main + two-Pi relay/offline/busy experiment passed**.
Full S1-S5 acceptance remains incomplete; the current run covers only the
communication and idle/busy attention portions detailed below.
Every implementation claim must name its scenario, command, inputs, observed result
and limitations. Historical NATS experiments do not satisfy Manifold acceptance.

## Requirement ledger

### Fifty-message native communication benchmark (executed, passed)

Owner requested exactly 50 new messages and agent communication speed evidence.
Reuse actual Main and the existing low-reasoning alpha/beta sessions; no new
sessions, code assignments, broker changes or runtime source edits. Namespace
`speed50_01`, five conversations `speed50_01_c1`..`c5`, each exactly ten messages:
Main -> alpha <-> beta -> Main. Five independent chains exercise concurrent mail
and busy-boundary/coalescing behavior. Baseline: eight messages, 17 receipts,
three distinct bound Pi sessions, all inboxes empty and local broker connected.

Acceptance: exactly 50 new immutable rows, correct per-chain counters/routes/
correlation, 50 explicit ACKs, 100 stable send/ACK receipts, no lost/extra messages.
Native tools perform all sends/ACKs; one initial operator protocol per participant,
then no parent relay/round-robin prompting. Main starts five chains and drains the
five finals. Evidence-only Node/SQLite read-only observer under ignored
`.pi/manifold/experiments/communication-Q1g7ZA/speed50_01/` performs no identity
binding or traffic. Measure publication/observation, worker response and worker
ACK latency separately; Main drain latency includes observer/model delay and is
not a worker-speed metric. Report workload-specific throughput, not broker/model
capacity or a latency guarantee. Runtime source hashes froze before traffic.

Executed `node <benchmark-dir>/measure.ts self-test`, then `wait` (one bounded
read-only observer, no inference polling) and `report`. Exactly 50 new messages,
50 recorded publications, 50 observations, 50 explicit ACKs and 100 exact stable
send/ACK receipts. All five chains had counters 1..10, permitted routes and exact
predecessor correlations; no extra durable message. Three distinct active Pi
bindings remained. Final Main native status: connected, not paused, pending=0;
both independent low-reasoning openai-codex/gpt-6.1-sol workers were idle.

| Measured interval | Samples | Median | p95 | Maximum |
| --- | ---: | ---: | ---: | ---: |
| Acceptance -> recorded publication | 50 | 394 ms | 914 ms | 925 ms |
| Acceptance -> durable observation | 50 | 223 ms | 694 ms | 752 ms |
| Input acceptance -> worker successor acceptance | 45 | 12,794 ms | 19,896 ms | 20,391 ms |
| Input observation -> worker successor acceptance | 45 | 12,623 ms | 19,416 ms | 20,376 ms |
| Input acceptance -> worker ACK | 45 | 14,934 ms | 21,966 ms | 22,211 ms |

First acceptance 1792861274128, final acceptance 1792861405623: **131.495 s**
for the 50-message flow (**0.380 messages/s**, approximately 22.8/minute).
Individual ten-message chains reached final acceptance after 108.151, 113.640,
117.543, 125.930 and 131.479 seconds respectively. Full drain including Main's
five final ACKs: **178.400 s**. Main was occupied by the observer/current model
turn and deliberately drained finals afterward; its ACK median 60.841 s / p95
70.233 s includes that test/observer scheduling delay and is not idle-Main latency
or worker processing speed. All five finals were already durably observed.

Per-agent input-acceptance -> response medians/p95: alpha (25 samples) 17.331 /
20.174 s; beta (20 samples) 8.760 / 12.159 s. ACK medians/p95: alpha 19.366 /
22.048 s; beta 10.950 / 14.242 s. The agents had different prior context and
unequal work counts; this is not a controlled model/agent A/B comparison.

Interpretation: observed mail discovery was sub-second here; the dominant measured
interval came after observation, in queued agent/model/tool processing. This run
does not isolate model compute from provider/tool-turn scheduling. Five small-body
dependent concurrent chains are not a maximum-throughput test. SQLite discovery
may precede recorded NATS flush/publication; do not call observation delay raw
broker latency or proof that every discovery used a NATS hint. Percentiles use
nearest rank, host Date.now millisecond records; no latency guarantee or
exactly-once model/external-effect claim.

Evidence in ignored `<benchmark-dir>`: `measure.ts`, `source.sha256`,
`source-verification.txt`, `before-main-ack.json`, `result.json` (all 50 rows),
`agent-breakdown.json`, `final-project-snapshot.json`, `alpha-final.txt`,
`beta-final.txt`. Native assertions verified the original eight messages and
17 receipts stayed exactly unchanged; project totals are 58 messages/117 receipts,
every inbox drained. `sha256sum -c` passed for every runtime source file;
`git diff --check` passed. No source changes, broker changes, extra sessions or
parent prompts between hops. Only the ledger and ignored measurement evidence
were written for this benchmark; original owner edits were preserved.

### Fifty-message medium-reasoning comparison (executed, passed)

Owner requested a fresh two-agent pair on DeepSeek Flash with medium reasoning
to compare against the earlier run. Isolated root
`.pi/manifold/experiments/communication-Il90DM`, project
`experiment_0de02d60-338d-43e9-b9b5-f7416f0fcb0e`, run `speed50_02`. Two fresh
panes `w9:pE`/`w9:pF`, `bench-alpha`/`bench-beta`, `--model
deepseek/deepseek-flash --thinking medium`, `--tools manifold` only, same
five-concurrent-ten-message workload and read-only observer (self-check passed).

| Metric | gpt-6.1-sol low (speed50_01) | deepseek-flash medium (speed50_02) |
| --- | ---: | ---: |
| Agent response, acceptance -> successor (median) | 12,794 ms | **4,593 ms** |
| Agent response p95 | 19,896 ms | **6,463 ms** |
| Worker ACK from acceptance (median) | 14,934 ms | **6,944 ms** |
| Full 50-message acceptance elapsed | 131.495 s | **42.608 s** |
| Throughput | 0.380 msg/s | **1.173 msg/s** |
| Publication delay (median) | 394 ms | 575 ms |
| Observation delay (median) | 223 ms | 181 ms |

speed50_02 verified: 50 messages, 50 published/observed/processed, 100 exact
send/ACK receipts, correct routes and predecessor correlations, all inboxes
drained. All five ten-message chains finished in parallel at ~42.59-42.60 s.
Main's five final ACKs median 8.55 s; full drain 51.163 s (the earlier run's
Main drain was inflated by a long observer hold). Evidence in the ignored run:
`measure2.ts`, `observer-progress.json`, `wait.json`, `report.json`, agent
session dirs. Runtime source hashes were not re-frozen for this run; no source
edits occurred during traffic.

Interpretation: this compares two different providers/models (gpt-6.1-sol vs
deepseek-flash), not reasoning level alone, so the ~2.8x median-response and
~3.1x end-to-end improvement is attributed to the model change. Transport and
observation stayed sub-second in both runs; the gain is model turn latency.
Hardware-local observations only; no latency/throughput guarantee.

### Bounded operator footer/inspector (current change)

Owner's compact-footer follow-up: leading themed green `●` connected / red `○`
otherwise, then `Manifold · <identity> · <count> pending` (plus paused when set).
Exact pending/connected/degraded/stopped text remains in the inspector overview;
transport and attention behavior are unchanged. `npm run check` and the focused
inspector/boundaries tests passed: 12 passed, 0 failed/skipped (502.863481 ms).
Tests cover all four transport states, color roles, plain fallback, pause/error
display and committed ACK preservation when theme rendering throws. LSP reported
no findings (two confirmed clean, two silent-on-clean inconclusive).
Both existing idle agent sessions were reloaded; observed `● Manifold · beta ·
0 pending` and alpha equivalent. Herdr ANSI-visible capture confirmed beta's
success-colored dot (RGB 181/189/104 in its current theme); the detection source
is plain text and cannot verify color. Native beta inspector retained `Broker:
connected`, and Ctrl-C returned to chat. Ignored evidence: `dot-footer-ansi.txt`,
`dot-overview.txt` in the current run. `git diff --check` passed. No broker changes
or new sessions/model turns were needed.

Follow-up owner request: Escape goes back one level; Ctrl-C exits the entire
inspector to chat at any depth, without ACKing or changing pause state. A single
abort signal now dismisses native selectors and the message viewer; raw/Kitty
Ctrl-C is consumed only inside the inspector. `npm run check` passed;
`node --test tests/inspector.test.ts tests/boundaries.test.ts`: 12 passed,
0 failed/skipped (504.702197 ms), including every menu depth/direct-peer entry,
message details, raw/Kitty input, unchanged pause state and no parent reopening.
LSP reported no findings (two paths confirmed clean, two silent-on-clean
inconclusive). Native existing-alpha probe: `/reload`, `/manifold`, then
peer -> history -> message. Escape returned to history; reopen message and one
`herdr agent send-keys manifold-alpha-a7ea6f ctrl+c` returned directly to chat,
with the connected/unpaused footer. Read-only snapshot assertions passed: all
eight messages and 17 receipts unchanged. Ignored evidence in the current run:
`cancel-escape.txt`, `cancel-ctrl-c.txt`, `cancel-after.json`.
`git diff --check` passed; no communication/transport/schema behavior changed.

Owner authorized only a compact footer and one read-only inspector, reusing
runtime data. Acceptance checks: local connection/identity/pending/paused are
truthful; permitted routes derive from send's predicate; binding registration
never claims liveness; history remains caller-participatory, bounded and paged;
inspection never ACKs; message controls cannot inject terminal instructions;
Escape/navigation cannot pause attention or trigger inference inside the inspector;
shutdown clears stale status and transport updates it without new timers.

Implemented `/manifold [peer-id]`, host-native selection/text UI, derived peer
flags and optional history peer filtering over existing indexed windows. No new
database/schema, broker, agent supervisor or runtime dependency. Reuses installed
`@earendil-works/pi-tui` 0.86.1 (MIT) as a host peer; source/package metadata
inspected. Existing package dependency edits were preserved.

Executed: `npm run check` passed strict TypeScript and 700-line limits.
`MANIFOLD_TEST_NATS=nats://127.0.0.1:4222 npm test`: 24 passed, 0 failed/skipped,
562.34017 ms, including real transport status callbacks. Final exact-pair/self
history and stale/inactive/footer checks were followed by `npm run check` and
`node --test tests/inspector.test.ts tests/boundaries.test.ts`: 11 passed,
0 failed/skipped, 517.233836 ms. No unchanged full-suite rerun was needed.

Native UI executed in existing alpha `w9:p2`: `/reload`, `/manifold`, peer route
selection, `/manifold beta`, history-row selection and scrollable message details.
Observed connected alpha footer with 0 pending, separate registered send/receive
routes to beta/human, sent/received rows and distinct delivery timestamps. Escape
returned normally without adding pause; `/manifold-pause`, inspector open/Escape,
then explicit `/manifold-resume` preserved and restored the known pause state.
No model turn or new agent was used. One initial wait-for-text navigation attempt
did not confirm its destination; the original pane was inspected before reopening
the direct history view. No blind launch/input retry was used.

`node scripts/experiment.ts inspect <communication-Q1g7ZA-root>` plus native
`node --input-type=module -e <assertions>` compared the before/after snapshots:
PASS, all eight message rows and 17 receipts exactly unchanged; three distinct
active Pi session bindings after reconciled reload. Ignored evidence:
`<root>/inspector-ui-evidence.txt`, `inspector-overview-wait.json`,
`inspector-after.json`. Other sessions still require reload; operator-only manual
activation must be repeated after reload. No runtime/source copying into panes.

Local read-cost probe (`node --input-type=module -e <fixture benchmark>`): 200
retained/ACKed fixture messages, 100 samples/read. Footer status+format median
0.089442 ms / p95 0.146096 ms; peers 0.090623 / 0.171890 ms; bounded peer-history
window 0.336902 / 0.456061 ms. Temporary fixture cleaned; hardware-local observations,
not latency guarantees. `git diff --check` passed. Sparse peer navigation can
require extra windows; no pair index/schema migration was added.

LSP limitation: initial stale constructor/missing-peer findings were reconciled
against full tsc, successful native loading and LSP hovers resolving the five-arg
constructor and imported Text class. Final push-only LSP still retained one old
missing-TUI diagnostic and could not confirm clean for three paths; no claim of
a completely clean LSP report. Strict compiler and behavioral checks passed.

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
