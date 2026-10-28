# Acceptance ledger and delivery sequence

Status: **bounded live Main + two-Pi relay/offline/busy experiment passed**, and a
**live two-session Manifold-provisioned launch with native-tool exchange passed**.
Full S1-S5 acceptance remains incomplete; the current runs cover the
communication, idle/busy attention and bounded launch portions detailed below.
Every implementation claim must name its scenario, command, inputs, observed result
and limitations. Historical NATS experiments do not satisfy Manifold acceptance. Separate ledgers: [research profile](acceptance-research-profile.md), [profile composition](profile-composition.md#acceptance-ledger), [PM coordination](pm-coordination.md#acceptance-ledger).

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
returned normally without adding pause; `/manifold pause`, inspector open/Escape,
then explicit `/manifold resume` preserved and restored the known pause state.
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

### Slice 3a organization core (deterministic, passed; live test-4 entry below)

Owner-authorized D8.1-D8.8 organization core. Implemented: separate strict
`.pi/manifold/teams.json` with template inheritance/caps/permissions and a
stored digest; additive SQLite schema v2 with zero-live-attempt migration; team
create/scale/drain/retire under caps and retire policy; planner task queue with
dependency checks; assignment phase machine with replay-safe receipts; atomic
path/shared-resource claims released only at completed/failed; sequential, mesh,
hub, relay and mixed topology guards; bounded `org.status/blueprint/teams/tasks`
reads. New organization mutations are denied when no blueprint is active. The
organizer skill is Manifold-owned and agent-agnostic.

Executed commands and observed results:

- `npm run check`: passed strict TypeScript and the repository 700-line limit.
- `node --test tests/teams-blueprint.test.ts tests/team-lifecycle.test.ts tests/topology.test.ts tests/assignments.test.ts tests/claims.test.ts
  tests/migration-v2.test.ts`: **25 passed, 0 failed/skipped**, 467.840558 ms.
- `npm test`: **49 passed, 0 failed, 1 skipped**, 744.515738 ms. The skipped case
  is the opt-in real NATS transport probe because `MANIFOLD_TEST_NATS` was unset.

Covered deterministically: blueprint strictness/version/digest, inheritance depth/non-weakening, task-kind/topology validation,
team permission/cap/lifecycle replay, sequential holder denial, mesh converger closure, hub aggregation exclusivity, relay predecessor rejection, mixed phase override, assignment
phase/replay/one-incoming/lead auto-claim, atomic ancestor/descendant and
shared-resource claim conflicts, release only after completed/failed, and v1->v2
additive migration with live-attempt refusal and unknown/future-database refusal
without reset. Team-cap correction: retired/archived rows retain history but no
longer consume capacity in create/propose/dispatch. Executed lifecycle +
coordination-3b suites: 21/21 pass; six regressions failed before the fix; check passed.

Limitations and unproven claims: no real NATS organization traffic, no live Herdr
launch verification (3c), no automatic scale/retire execution, and no owner
feature acceptance. The live test-4 probe and the later 3b deterministic checks are
recorded separately; neither proves owner acceptance. Claim checks protect cooperating Manifold operations, not arbitrary
shell writes. Blueprint changes after activation fail closed until a reconcile
boundary; the only empty-blueprint adoption path requires zero teams, zero
assignments and zero live attempts. No commit, push, broker restart or service
change was performed.

### Slice 3a live organization probe (test-4, executed; read-only evidence)

Owner-authorized live organization run against the existing isolated test-4
project, not a claim of owner feature acceptance. Observed from the session logs
and the persisted database; no fixture, database, broker or session was modified
during this review.

- Project `experiment_2421d069-14c0-47c9-9fb7-5df8fc78929e`, blueprint digest
  `e9333b31…`; two logical teams were created from blueprint templates (`mesh`,
  two quant members; `delivery`, architect/engineer/reviewer), both `active`.
- Two completed assignments walked the full assigned -> reported -> finalized ->
  completion_sent -> completed phase machine; one earlier design assignment was
  explicitly cancelled. Twelve phase rows record the transitions.
- Three path claims (`.dev/test-4/out/f1`) were released; zero claims remain
  active. Task rows include done design/implement work and a cancelled early task;
  dependency promotion itself is proven by the deterministic 3b tests, not by
  this earlier live run.
- Two DENIED probes (three calls) were exercised: a non-permitted worker `team.create`
  (`DENIED: Role cannot create this template`) and non-assignee `report`
  (`DENIED: Only the assignee may report this assignment`).
- Worker schema-error evidence: the engineer and reviewer workers loaded the
  exact-field `manifold` skill and recorded **zero INVALID_REQUEST** schema
  errors; their only rejected calls were the DENIED probes above. The requested
  "zero schema errors after the exact-field skill" target is therefore met for
  those two workers, but **not across the whole run**: the lead, architect,
  quant1 and quant2 sessions recorded 15 INVALID_REQUEST calls in total (missing
  `requestId`/`reason`/`feature`/`body`, extra `task`/`team` fields). This entry
  records the residual gap rather than claiming a clean six-session run.
- Three sessions still had live attempts at read-only inspection time; no release
  or cleanup command was run. Messages, receipts and team history are retained.

Executed-read-only evidence: the session analyzer
`node .dev/impl-sessions/analyze-errors.mjs` (per-agent op/error counts, two
distinct DENIED reasons, 15 schema errors) and an inline `node:sqlite` read-only
snapshot of teams, members, tasks, assignments, phases, claims, intents, attempts,
messages and receipts. No `.dev/test-*` file was written.

Limitations: this is a live test-4 organization probe, not owner acceptance; the
architect/quant/lead schema errors remain an operator/skill gap to improve, not a
contract pass. Topology DENIED coverage beyond the two probes, real NATS
organization traffic, automated staffing and live 3c launch verification remain unproven.

### Slice 3b planner and coordinator (deterministic, passed; live pending)

Owner-authorized 3b implementation per [organization.md](organization.md): planner
task graphs, dependency readiness/promotion, coordinator team matching and
active-team reuse, draining exclusion, creation-intent proposals, atomic claims,
and evidence-backed scale/retire proposals under `mayDispatch`/`mayAssign`/
`mayScaleTeam`/`mayRetireTeam`.

Executed commands and observed results:

- `npm run check`: passed strict TypeScript and the repository 700-line limit.
- `node --test tests/coordination-3b.test.ts`: **7 passed, 0 failed/skipped**,
  502.450363 ms. Covers task-graph planning/replay, dependency promotion, ready
  reads, active-team reuse and assignee rotation, atomic claim conflicts,
  deterministic creation-intent reuse, explicit intent replay/uniqueness, draining exclusion, scale/retire evidence
  without lifecycle change, planner/dispatch permission denials, cycle rollback
  and the 64-task/50-page limits.
- `npm test`: **61 passed, 0 failed, 1 skipped**, 747.658865 ms. The skipped case
  is the opt-in real NATS transport probe (`MANIFOLD_TEST_NATS` unset).

Limitations: no live Pi/Herdr planner/coordinator probe, no real NATS
organization traffic, no live 3c launch verification, no automatic scale/retire
execution and no owner feature acceptance. A proposed team is a logical record
until an explicit 3c launch is reconciled. Claim enforcement protects cooperating
Manifold operations, not arbitrary shell writes. Failure/cancelled dependencies
remain blocked until the planner or owner resolves them. No commit, push, broker
restart or `.dev/test-*` modification was performed.

### Slice 3c launch execution and reconcile (deterministic, passed; live pending)

Owner-authorized 3c implementation per [organization.md](organization.md). The
Herdr control surface was inspected read-only (`herdr agent`, `herdr pane`,
`herdr agent start`, `herdr pane get`, and `herdr api schema --json` for the
started-agent/pane response identity). No live Herdr session was launched.

Implemented: optional owner-authored blueprint `launchProfiles` with strict
`kind/executable/model/cwd/arguments/pane/timeoutMs`; credential/env/cwd/panes
validation; additive `launches` table; creation intent states
`proposed -> launch_requested -> reconciled (success/failed)`; per-member launch
states `requested -> launching -> launched/uncertain/failed`; `launch` opt-in on
`team.create`/`team.scale`; `team.launch` for proposed 3b intents; `org.launches`
read page; owner-only `team.reconcile` plus `/manifold reconcile`; pending launches
block retirement. Storage uses an injected `Launcher`; the extension injects the
default Herdr launcher; tests inject a fake and never spawn a real session.

Executed commands and observed results:

- `npm run check`: passed strict TypeScript and the repository 700-line limit.
- `node --test tests/creation-3c.test.ts`: **7 passed, 0 failed/skipped**,
  415.062734 ms. Covers fake-launcher create/scale success and scale-cap rejection, Herdr command
  construction, profile strictness and cwd containment, missing-profile failure,
  uncertain-launch duplication blocking, owner-only observed-identity reconcile,
  definite-failure termination, proposed-intent launch/member insertion,
  already-bound skipping, pending-launch retirement blocking and no launch unless
  explicitly requested.
- `npm test`: **68 passed, 0 failed, 1 skipped**, 846.366391 ms. The skipped case
  is the opt-in real NATS transport probe (`MANIFOLD_TEST_NATS` unset).

Limitations: the default Herdr launcher was not executed against a real pane, so
actual `agent start` arguments, JSON identity extraction, pane-cwd equality,
`agent_not_ready` handling and uncertain/timeout classification are source/schema-
inspected but not live-verified. Only the Pi kind is supported in this slice; every
concurrent launch needs its own available pane. Reconcile ends the creation intent,
not the observed session. No real NATS organization traffic, live organization
probe, owner feature acceptance or exactly-once external-effect claim is made. No
`.dev/test-*` fixture was modified and no session was launched.

### Slice 3d proactive watchdog (deterministic, passed; live timer pending)

Owner-authorized 3d implementation per [organization.md](organization.md): additive `expectations` table with a partial unique open-expectation index; assign -> assigner awaits reported, report -> assignee awaits finalized, finalize -> assigner awaits completion_sent, complete -> assignee awaits completed, and the closing finalize accept fulfills completed; fail/cancel closes open rows. Blueprint `reportedMs`/`finalizedMs`/`completionSentMs`/`maxDeadlineMs` defaults with bounded `assign.deadlineMs`; the final completed row uses the completion-sent deadline. The SQLite-only watchdog has no role gate, never writes assignments or claims, coalesces fresh fulfilled/escalated rows into one metadata-only custom notice, sets operator pause only on the explicit `/manifold pause` command, shows a transient failed-notice retry separately as `· notice retry`, never pauses on Escape/Ctrl-C or an aborted turn, and stops on shutdown. BUG-R keypress-pause rework (executed, passed): removed the legacy `agent_end` aborted-turn pause and kept lead's terminal-input no-pause edit. BUG-S rework: `Attention.cancelTurn()` is now non-lossy (it never advances `announced`), so an undelivered revision still announces at the `agent_settled` flush and a failed-notice retry survives cancellation. `tests/attention-keypress.test.ts` covers Escape/Ctrl-C, aborted `agent_end`, an `announced=N`/`pending=N+1` cancel, notice retry after settle, footer operator/retry distinction and operator pause/resume; `tests/boundaries.test.ts` keeps the cancellation decision explicit as `paused:false` with a justification comment; `specs/communication.md` and the `src/extension.ts` terminal-hook comment now state that an aborted turn leaves undelivered revisions unannounced until settle and that only `/manifold pause` sets operator pause while notice retry is distinct (corrected under the lead's rework authorization). BUG-S targeted `node --test tests/attention-keypress.test.ts`: 4 passed, 0 failed. `npm run check` passed (strict TypeScript and 700-line limit) and `npx tsc --noEmit` was clean after the rework. Full `npm test`: 155 tests, 154 passed, 1 skipped (opt-in real NATS), 0 failed, 1647.574983 ms. No new live TUI probe and no owner acceptance inferred.

Executed: `npm run check` passed strict TypeScript and the 700-line limit. `node --test tests/watchdog.test.ts`: **6 passed, 0 failed/skipped**, 396.542921 ms, with an injected clock and fake notify callback (no real timer): fulfillment wakes once, overdue escalates once, deadline override and the full phase sequence work, a worker-owned expectation needs no role gate, two fulfilled expectations coalesce into one notice, failure closes expectations, and timeout mutates no assignment/task/claim. `npm test`: **74 passed, 0 failed, 1 skipped**, 893.102795 ms; the skip is the opt-in real NATS probe.

Limitations: the one-second timer and Pi custom-notice path were not exercised in a live session (tests call `tick`); expectations are not backfilled for pre-3d assignments; the in-memory announced set may repeat one notice after restart. A deadline or quiet pane is not failure proof: the watchdog never cancels, reassigns, asks a peer or speaks for the agent. No real NATS/model traffic, owner acceptance or `.dev/test-*` change occurred.

### Slice 3e pane provisioning (deterministic + bounded live passed)

Owner-authorized 3e per [organization.md](organization.md) and D8.20-D8.23. Herdr was inspected read-only (`tab list`, `pane list`, `api schema --json`, `tab create`/`pane split --help`); no tab, pane, agent or session was created. Implemented: optional `LaunchProfile.pane` plus optional `tab` label and `newTab`, with a "pins or provisions, never both" refinement; `PaneProvider.provide(teamId, label, options?)` with a fail-closed default; `src/panes.ts` layout planning (exact 2x2: A right, A down, right pane down; x-of-y pages beyond four); a Herdr CLI provider over `tab list/create` and `pane list/split` injected by the extension; meaningful team-scoped names (`team-<teamName>-<agentId>`, leads `lead-<agentId>`, lead tab `lead`, Herdr's 32-character lowercase limit); one provisioned pane per unbound member for `team.create`/`team.scale` with `launch: true`, recorded once in the launch row (write-once trigger) before `herdr agent start`; provisioning failures are definite pre-effect failures and are never retried.

Executed: `npm run check` passed strict TypeScript and the 700-line limit (`src/storage/org.ts` 699, `tests/provision-3e.test.ts` 252). `node --test tests/provision-3e.test.ts`: **10 passed, 0 failed/skipped**, 591.683504 ms, using a fake `PaneProvider`, a fake launcher and an injected Herdr CLI runner (no spawn): 2x2 cap and `lead-1`/`lead-2` overflow, `newTab` forcing the next tab, provider tab-create/split arguments and definite failure on unparseable output, per-member team-scoped names and recorded panes, pinned profiles skipping provisioning, scale provisioning, no double provision on replay or late retry, fail-closed without a provider, profile schema exclusion and bounded unique names. `npm test`: **84 passed, 0 failed, 1 skipped** of 85 (934.687838 ms); the skip is the opt-in real NATS probe.

Limitations: no live provisioning or `agent start` was executed, so CLI result parsing, the pane-cwd equality check on a freshly created pane and agent readiness are source-inspected only; the cap is four panes per tab, not literal square geometry; a provisioning failure can leave an orphan tab or pane; lead detection is the `lead` member role. No real NATS/model traffic, owner feature acceptance or exactly-once external-effect claim is made, and no `.dev/test-*` fixture was read or modified.

### Slice 3f launch identity, hidden session path and BUG-Q termination (deterministic, passed; live pending)

Owner-authorized 3f per [organization.md](organization.md) and D8.24-D8.27; BUG-Q revised retirement. The launch command carries `--model <model> --manifold-agent <agentId> --manifold-root <root> --session-dir <root>/.pi/manifold/sessions/<agentId>` before the owner-approved profile arguments; identity comes from the launch intent and canonical store root, and profile arguments naming any identity flag are schema-rejected. Adopting projects must ignore `.pi/manifold/sessions/`. Every provision is recorded append-only in `provisioned_panes(team, agent, pane, tab)`. `team.retire` plans provisioned panes/tabs and live attempts in a decision transaction with no external calls, closes them through an injected `SessionTerminator` outside every write transaction, then revalidates in a record transaction that refuses new/rebound attempts and shared panes and tolerates sessions that ended their own attempts before marking the team `retired` and auditing every planned attempt. Closure is write-once, idempotent on replay; external failure records nothing and leaves the team `draining`.

Executed (current tree): `npm run check` passed strict TypeScript and the 700-line checks. `node --test tests/termination-3f.test.ts tests/termination-idempotency.test.ts`: **19 passed, 0 failed/skipped** (BUG-Q decision/record, self-ended attempts, new/rebound attempts, shared panes, partial close, attempt-ending terminator fake). `node --test tests/creation-3c.test.ts tests/provision-3e.test.ts`: **25 passed** (identity flags, hidden per-agent session directory, profile override rejection, path/ignore probes). `npm test`: **154 passed, 0 failed, 1 skipped** of 155; the skip is the opt-in real NATS probe. No tab, pane, agent, retire or close command was executed live.

Limitations (UNTESTED/OUT OF SCOPE): W6 crash between external close and record leaves the original attempt audit undercounted; the shared-pane guard is checked at decision time and revalidated at record time but not atomically with external close; live Herdr absence text is unverified; no live retire or live cancel probe was run; the four recovery panes were started directly through Herdr and are not managed by Manifold retirement. Also unverified: close-result parsing, `agent start`, Herdr tab-id reuse and live session-path writes; a terminator failure leaves the team draining for an explicit retry and never claims a close happened; lead detection remains the `lead` member role; no real NATS/model traffic, owner feature acceptance or exactly-once external-effect claim is made, and no `.dev/test-*` fixture was read or modified.

### Slice 3g/3h exact layout, meaningful names, x-of-y tabs and small live test (executed, passed)
Fixed Herdr's 1..32 lowercase name limit and the 3+1 split bug. `launchName` is meaningful and bounded; `planPane` now splits A right, A down, then the right pane down, giving exact 2x2. `team.create`/`team.propose` accept a unique meaningful `name`; tabs are `team-<name>`, or `team-<name>-<x>-of-<y>` when more than four members need panes; the non-secret `serversEnv` value is passed to provisioned panes. Workspace correction pins discovery/create/rename to captured caller `HERDR_WORKSPACE_ID`, explicitly passes `--workspace`, rejects foreign creation results and refuses missing context (no UI-focus fallback). `npm run check` passed; `tests/provision-3e.test.ts` 16/16; `npm test` 99 passed, 1 skipped (opt-in NATS).
Live ignored fixture `.dev/small5pad5`: lead-1 used the native tool to create named team `small-squad` (template `squad`, five workers, `launch: true`). Tabs `team-small-squad-1-of-2` (four 82x26 panes) and `team-small-squad-2-of-2` (one pane) were correct; all five launches reached `launched` and bound distinct sessions. NATS was `connected` and the lead-to-w01 message has non-null `published_at`/observed/processed times.
The same run completed one native assign -> report `SMALL_OK` -> finalize accept -> completion_sent -> completed cycle; task `done`, zero pending mail. `verify.mjs` asserted names, 4+1 tabs, exact rectangles, five launches/sessions, NATS publication and phases. Corrected workspace run: `node .dev/test-5-workspace.ts verify .dev/test-5-manifold-972d774e/run.json` passed: four named teams, 16 launched workers plus lead, all 17 panes in Manifold `w9`, four exact 2x2 tabs (`w9:t1Q`..`w9:t1T`), all DeepSeek Flash/low (actual TUI footers; lead session metadata too), Occam pane IDs unchanged. Evidence: `.dev/test-5-manifold-972d774e/verified.json`. Previous test panels/processes were already absent; this used a fresh root and preserved old databases. This corrected run tested staffing/location/model selection only, not task execution or feature acceptance.
Limitations: `team.scale` relabeling is covered by a deterministic 4-to-5 test (existing tab renamed to `-1-of-2`, next tab `-2-of-2`) but not yet exercised live; termination, live watchdog timing, owner acceptance and exactly-once effects remain unverified. The failed old test-5/3g panels were closed; no `.dev/test-*` fixture or broker service was changed.

### Verified communication prerequisites (current)
- `npm run check`: strict TypeScript and the 700-line limit passed; host SDK resolved by local ignored links, not duplicated packages.
- `MANIFOLD_TEST_NATS=nats://127.0.0.1:4222 npm test`: **18 passed, 0 failed, 0
  skipped**, 539.795443 ms observed. Covers strict native schema, atomic storage,
  retries/ACK drain, post-commit metadata failure, corrupt receipts, unsafe paths,
  contention, native attention adapter and real NATS hint/flush/reconciliation.
- Provider-schema and phase recovery: initial missing-requestId regression plus 18/18 focused checks passed; the baseline live `.dev/test-5-small-work/verified.json` recorded 3 completed tasks, 8 contributors, 34 published/ACKed messages (6 peer), correct results, 9 DeepSeek Flash/low sessions, exact 2x2 tabs, unchanged foreign snapshot and zero missing-requestId errors, but 11 other rejected calls plus one terminated turn. Subsequent fix retains full per-operation schemas (including cursor types), adds scoped/read-only `org.assignments` with exact IDs/current phase/derived nextAction, puts IDs in model-visible watchdog content, defers busy delivery and suppresses superseded phase notices. `node --test tests/assignments.test.ts tests/watchdog.test.ts tests/boundaries.test.ts`: 19/19 passed; `npm run check`, `npm test` (102 passed, 1 opt-in NATS skipped) and `git diff --check` passed. Clean-pane rerun used the identical operator protocol, two four-member teams plus lead, fresh `.dev/test-5-small-work-r2/root`, and no broker/service changes. `node .dev/test-5-small-work/verify.ts .dev/test-5-small-work-r2 --wait` completed all 3 handshakes/8 contributions but FAILED the unchanged strict oracle because one otherwise correct latency report was double-encoded JSON. Separate explicit decoding/assertions verified every numeric result and HOLD decision, plus dependency order; 41 messages were published/ACKed (12 peer), 21 assignment-read calls, 4 watchdog notices. Rejected calls fell 11->2 (both omitted op); terminated turns 1->0, original stream-error cause remains unconfirmed; assignment-phase interval 153.818->100.317 seconds is one observed pair, not a causal benchmark. All 9 models remained DeepSeek Flash/low and all test panes stayed in w9 with two exact 2x2 tabs; all 9 sessions were paused after completion. The foreign-pane ID snapshot changed during the run, so its equality assertion FAILED and no unchanged-foreign-panels claim is made for this rerun; no test operations targeted those panes. NOT a full clean pass: two malformed calls, double encoding and foreign snapshot mismatch remain explicitly recorded. Evidence: `.dev/test-5-small-work-r2/observed.json`, `verify.log`, `comparison.json`; old databases and reports retained. Final format correction adds schema-validated send/report/complete examples directly to native tool metadata, explicit mandatory-op guidance and single-encoded JSON evidence guidance; no operation inference, automatic IDs or storage transformation. `node --test tests/boundaries.test.ts tests/assignments.test.ts tests/communication.test.ts`: 19/19 passed (626.54739ms); strict check passed. Identical fresh `.dev/test-5-small-work-r3` rerun was BLOCKED, not passed: verifier exited 2 after five minutes; seven workers could not import installed Pi provider chunk `openai-completions-CYGM3XXP.js` from `chunk-CMRUVXTE.js`. All nine w9 test sessions were paused; two assigned tasks, one dependent pending task and ten accepted messages (eight pending) were preserved, not cancelled or erased. The external Pi installation was not modified. Evidence: `.dev/test-5-small-work-r3/blocked.json`, `timeout-diagnosis.json`, `verify.log`; live zero-error/format acceptance remains unverified until the host runtime is consistent. No owner feature acceptance. Owner-authorized recovery after the confirmed in-place Pi update: `.dev/test-5-small-work-r3/restart.ts` closed only its three w9 test tabs/nine processes, verified those processes exited, reconciled exactly nine old bindings using audited Store.releaseAgent, recreated two exact 2x2 worker tabs plus lead, and resumed the SAME nine session files and database. All task IDs and ten already accepted messages were asserted unchanged before relaunch; original launch observations remained historical, replacement operator panes were separately recorded. The preserved test then completed all three full handshakes with eight contributors, 30 published/ACKed messages (six direct peer), zero pending mail, correct independently recalculated results, single-encoded JSON and HOLD decision. All nine actual footers were DeepSeek Flash/low; unrelated pane IDs matched the restart snapshot. No new missing-module errors occurred. NOT a strict zero-error pass: three post-restart rejections remained (two premature complete calls and one ACK carrying an extra field); historical pre-restart host errors were retained, not erased. All nine finished test sessions were paused again. Evidence: `restart.json`, `recovery-progress.json`, `recovery-results.json` in `.dev/test-5-small-work-r3`. No global package installation change, broker/service change or owner feature acceptance.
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
- Config/teams filename refactor and selector (executed, passed): renamed `.pi/manifold/manifest.json` -> `config.json` and `.pi/manifold/blueprint.json` -> `teams.json`, plus examples `communication.manifest.json`/`communication.blueprint.json` -> `communication.config.json`/`communication.teams.json`, updating `src/policy.ts` (`CONFIG_PATH`), 14 test files, `scripts/experiment.ts`, README, `docs/architecture.md` and specs; internal `Blueprint`/`BlueprintSchema`/`loadBlueprint`/`blueprintDigest` names are unchanged. New `teams` selector in `ManifestSchema`: `false` (default) reads no teams file and keeps every organization mutation denied, `true` reads the canonical `.pi/manifold/teams.json`, and a non-empty string (<=4096) reads that `safePath`-resolved in-root path (no symlinks, no escape); a selected but missing, non-regular, oversized or invalid file throws `INVALID_REQUEST` and the old silent `ENOENT -> undefined` fallback is removed. It is wired through `loadBlueprint(root, teams)` in `Store` and `OrgStorage.assertCurrent`. Because the existing declared team catalog occupied the `teams` key, that array is now `teamIds` (same 1..64 distinct-Id validation in `validatePolicy`); no owner-visible behavior changed. `tests/teams-selector.test.ts` 4/4: omitted `teams` validates as `false`; `teams:false` with a present-but-ignored teams file denies `team.create` with `DENIED` 'No owner blueprint is active for organization operations.'; `teams:true` without the file throws `INVALID_REQUEST`; `teams:'.pi/manifold/custom-teams.json'` loads that file (team.create accepted) and `'../outside-teams.json'` is `DENIED`. Every organization fixture now sets `teams:true` before writing its teams file, and the shared fixture defaults to `false`. Profile naming correction (implemented and verified): pointer mode is `clone`, local storage is `.pi/manifold/profiles/NAME.json`, journal fields are `cloneAction`/`clone`, and no fork/unfork alias exists. Lead independently ran loader/guard 23/23, commands/journal/binding 18/18, cache 11/11 and watchdog 9/9. Dedicated reviewer rev-1 reported PASS: `npm test` 276 passed, 0 failed, 1 opt-in NATS skip; `npm run check` and `git diff --check` passed. Executed on this repository: `node --input-type=module -e <offline naming conversion>` under the shared operator lock, after all team handshakes completed and all sessions were stopped. Moved `fork/` to `profiles/` and atomically rewrote the pointer to mode clone; profile bytes were unchanged (SHA-256 df8ce5d5fc311259c0c0e2c6a60bc9086480cced9afa9a935e2215537549944b), loaded policy/blueprint digests matched unchanged DB metadata, and read-only SQLite data_version was unchanged. Live attempts/assignments/claims, pending launches and waiting expectations were zero; no journal remained, old directory was absent and operator lock released. No reactivation/network probe performed; project.json inline/reference-only and USAGE.md remain queued.
- Executed evidence: `npm run check` -> 'Strict TypeScript and repository 700-line checks passed (host SDK peers linked locally).'; `npm test` -> 107 tests, 106 pass, 0 fail, 1 skipped (opt-in NATS), 951.973486 ms. Both also carry a separate pre-existing host-SDK drift fix, not part of this refactor: the `tests/boundaries.test.ts` fake context is now typed `ExtensionToolContext` with `tools: []` and a throwing `executeTool`, clearing five `TS2345` errors that were present before any edit here. Limitations: no live Pi/NATS run and no owner feature acceptance in this change; `.dev/` experiments and generated `.pi/manifold/experiments/**` material were not read or modified.
- Teams-blueprint module/identifier rename (executed, passed): `git mv src/blueprint.ts src/teams-blueprint.ts` and `tests/org-blueprint.test.ts tests/teams-blueprint.test.ts`; `Blueprint`->`TeamsBlueprint`, `BlueprintSchema`->`TeamsBlueprintSchema`, `BlueprintSummarySchema`->`TeamsBlueprintSummarySchema`, `loadBlueprint`->`loadTeamsBlueprint`, `blueprintDigest`(function)->`teamsBlueprintDigest`, `blueprintFile`->`teamsBlueprintFile`, `validateBlueprint`->`validateTeamsBlueprint`, `validateBlueprintPolicy`->`validateTeamsBlueprintPolicy`, `blueprintSummary`->`teamsBlueprintSummary`, `BLUEPRINT_PATH`->`TEAMS_BLUEPRINT_PATH`, `BLUEPRINT_COLUMN`->`TEAMS_BLUEPRINT_COLUMN`, `blueprintHash`->`teamsBlueprintHash`, and local `blueprint`->`teamsBlueprint` in loaders, coordination, herdr, the launch environment, `Store`/`OrgStorage` fields and all test fixtures. Deliberately unchanged as storage/protocol internals: the metadata `blueprint` column, `teams.blueprint_digest`, the wire fields `blueprintDigest` on `TeamSchema` and `org.status`, and every error-message string. NOT changed: protocol op `org.blueprint` stays as-is because `org.teams` already exists as the team-paging op; renaming onto it would be a protocol change and was reported instead of guessed. Executed evidence: `npm run check` -> 'Strict TypeScript and repository 700-line checks passed (host SDK peers linked locally).'; `npm test` -> 107 tests, 106 pass, 0 fail, 1 skipped (opt-in NATS). Limitations: no live Pi/NATS run and no owner acceptance; behavior, storage and the wire protocol are unchanged apart from source identifiers and the deferred op name.

### Live three-session communication probe (current run)

Owner authorized Main plus exactly two independent low-reasoning Pi sessions,
communication only, including a busy-recipient scenario. Fresh ignored root:
`.pi/manifold/experiments/communication-Q1g7ZA`; nonce
`a7ea6fdc-176e-46cb-b1f0-0475bbc06dfe`. Actual Main session
`01a16e87-b6f9-76f4-b883-32d1d371d356` in `w9:p1` is bound as human using
`/manifold activate`; native status reports connected. New panes alpha `w9:p2`,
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

## BUG-1 evidence (activation lifecycle, not a slice-3a feature)

Owner report: `STORAGE_UNAVAILABLE: Incompatible database version/project/root`
recurs on code changes or live Main reloads. Investigated deeply; full analysis and
fix proposal in `.dev/impl-report.md` (BUG-1). Summary of what is actually proven:

- **executed:** `npm run check` passed; `node --test tests/activation-recovery.test.ts`:
  3 passed, 0 failed/skipped (~0.46 s); `npm test`: 52 passed, 1 skipped
  (opt-in real NATS), 0 failed.
- **executed, isolated probe** `.dev/impl-sessions/bug1/activation-probe.ts`: stored
  version older/newer, foreign project and foreign root all refuse with
  `STORAGE_UNAVAILABLE` and retained message history (P1); a failed activation
  blocks every operation including `status` and clears on an explicit re-activate
  (P2); a crashed session's live attempt blocks reactivation with `CONFLICT` on
  every retry until manually reconciled (P3); a v1 database plus a live attempt
  refuses migration with `STALE_ATTEMPT` on every retry and stays at version 1 with
  no v2 tables (P4).
- **read-only inspection:** `.dev/test-4/root` is a consistent v2 database (no live
  attempts) that the current code opens; `.dev/test-3/root` is a v1 database with 13
  crashed-session live attempts and can never upgrade under 3a.
- **source-inspected:** `/reload` tears down the old extension instance
  (`session_shutdown`, `clearExtensionCache`, `moduleCache: false`) and preserves
  CLI flag values, so a cached activation error is per-instance; the durable block
  is the un-ended `attempts` row.
- Operational answer: a fresh `/manifold activate` after a settled reload does clear
  the cached error for version/project/root mismatches; activation is permanently
  blocked only by a stale live attempt, which has no in-tool recovery today.
- Limits: the exact live sequence in Main was not observed, no Pi session log was
  read, no fixture was modified, and no fix was implemented (the proposed changes
  touch `src/extension.ts` / `src/storage/database.ts`, outside the slice-3a write
  inventory).

### BUG-1 fix implemented (FIX-1..FIX-4, owner-approved)

Owner approved all four proposed fixes. Implemented and deterministically verified:

- FIX-1 activation self-heal: the last explicit activation arguments (agent, root,
  servers) are retained; while a cached activation error exists, one bounded
  re-activation is attempted per call (no loop, no timer, never for a never-enabled
  tool) and success serves the original request. Mutations are still refused when
  the retry fails, with the same safe error.
- FIX-2 read-only diagnosis: `status` returns
  `{ ok: false, active: false, code, message }` while activation is failed instead
  of throwing; state-changing operations keep throwing.
- FIX-3 diagnostics name the difference: `checkMetadata` and the v1->v2 preparation
  now report observed-versus-expected version/project/root (for example
  `stored version 1 versus running 2`), keep `STORAGE_UNAVAILABLE`, stay fail-closed
  and never mutate history. The migration target version now comes from
  `SCHEMA_VERSION` rather than a hardcoded literal.
- FIX-4 operator reconcile: operator-only `/manifold release <agentId> [reason]`
  plus `Store.releaseAgent` and an append-only `releases` audit table
  (agent, attempt, released_by=operator, request_id, reason, at; immutable and
  retention triggers). It validates the agent against the current policy, requires
  a live attempt, ends exactly that agent's attempt, is idempotent per attempt,
  refuses the currently bound agent, never touches other agents, has no
  heartbeat/lease/expiry, adds no cap bypass and is not reachable as a tool or peer
  operation.
- Hardening noticed while editing: corrupt `tasks.deps_json` now fails closed as
  `STORAGE_UNAVAILABLE` instead of surfacing a raw `SyntaxError`, and the internal
  `replay`/`mutate` helpers carry explicit result types (no runtime change).

Executed: `npm run check` passed strict TypeScript and the 700-line limit.
`node --test tests/activation-recovery.test.ts`: 4 passed, 0 failed/skipped
(~0.64 s), covering mismatch diagnostics naming version/project/root, retained
history, diagnosable `status`, one-retry self-heal, release reconcile + audit +
idempotency, and refusal of release as a tool operation. `npm test`: **53 passed,
1 skipped** (opt-in real NATS), **0 failed**, 820.947705 ms. `git diff --check`
clean. No live Pi/Herdr probe of `/manifold release` was run, no broker traffic was
produced, no `.dev/test-*` fixture was modified, and no owner acceptance is inferred
from these checks.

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

Record baseline outcomes as executed evidence, not fabricated runtime success; retain
native commands/results rather than another governance database.
- 2026-10-26 project.json-only implementation/USAGE: dedicated review PASS; `npm test` 272 pass, 0 fail, 1 opt-in NATS skip; corrected `node --test tests/experiment-prepare.test.ts` 1/1; `npm run check`, diff-check and script-disabled pack dry run passed. Inline/reference examples and legacy/mixed-input refusals independently verified; USAGE.md ships. Old-policy v1 upgrade remains unsupported as documented.
  Executed live v2 cutover via Node inline operator probe (`withOperatorLock` -> `loadActiveConfiguration` -> `rebindPolicyTo`): zero live work/mail, policy 30da3a2afbaa -> b3610b44f6d5, blueprint unchanged, 17 retained history tables content-hashed unchanged, prior audit rows unchanged and exactly one audit added; configuration bytes unchanged. A post-commit SQLite-row prototype assertion failed; read-only normalized comparison verified the values without repeating rebind. Final status matches both digests, no journal/lock remains, all sessions stopped; post-cutover live activation/network untested.
