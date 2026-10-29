# Acceptance log — 2026-10-28 onward

This log continues [acceptance.md](acceptance.md) after the 2026-10-26 baseline.
Entries are append-only evidence; the main ledger retains the requirement baseline
and historical probes.

- 2026-10-28 agent ergonomics slice: implemented `help`, `now`, `diagnose`,
  `org.list` (six list kinds), `assignment.close`, object `evidence`, list
  `fields` projection, triage-rich wake notices, and the `/manifold init` pointer
  in the missing-config error. Non-breaking: all previous ops remain.
  `npm run check` passed (TypeScript, 700-line and Markdown gates);
  `npm test` passed 417 tests with 1 opt-in NATS skip and 0 failures.
  New coverage: `tests/agent-ergonomics.test.ts` (9 tests), wake-notice assertion
  in `tests/boundaries.test.ts`, op documentation in `tests/docs-coverage.test.ts`.
  Limitation: no live NATS/agent run exercised `help`/`now`/`diagnose`; those are
  store/tool deterministic probes only. `dispatch` and `assign` remain separate by
  design (different authority); no namespace rename was attempted.

- 2026-10-28 issue reporting v1 (feature-gated, file-backed): implemented optional
  `issue {active,path,categories}`, `issue.template`, `issue.open`, strict
  category templates, exact-fingerprint extend, near-match CONFLICT with explicit
  extend/forceNew, per-agent caps, placeholder/secret rejection, writer lock and
  atomic JSON+Markdown files. No git, push, close or reopen. The block participates
  in the policy digest; selected profiles must agree on it. `npm run check` passed
  (TypeScript, 700-line and Markdown gates); `npm test` passed 429 tests with
  1 opt-in NATS skip and 0 failures. New coverage: `tests/issue-reporting.test.ts`
  (12 tests: config fail-closed, digest, template, create, extend, near match,
  replay, validation, caps, RequestSchema, composition, no git subprocess).
  Limitation: no live agent run filed a report; no real git clone/push path exists
  by design; close/reopen is explicitly out of scope.

- 2026-10-28 live issue enablement (owner-directed): the active `pm-managed` clone
  profile now carries `issue {active:true, path:/media/Development/AI/manifold/.dev/issues}`;
  `.dev` is gitignored. Stored policy was rebound with zero live attempts:
  `4220ccac2764 -> 53604647474c`, `changed=true`. A cutover probe bound `lead`,
  verified `IssueService.template('bug')` = `v1-5fb048cfd24a`, then released the
  probe attempt (audited; remaining live 0). `loadActiveConfiguration` reports the
  issue block and `.dev/issues` exists. Limitation: no agent has filed a live report
  yet; reports are local and gitignored until the path is pointed at a private clone.

- 2026-10-28 canonical config rename (owner-directed): `.pi/manifold/config.json` is
  now the only configuration file. Legacy detection, the `legacyFiles` fields, the
  footer legacy suffix and doctor legacy reporting were removed; there is no fallback
  or migration hint. The tracked live pointer was renamed with `git mv`, the active
  `pm-managed` profile and its issue block are unchanged, the policy digest stayed
  `53604647474c` (the filename is not hashed) and live attempts remained zero.
  Examples were renamed to `config.*.example.json` and nested `config.json`.
  `npm run check` passed; `npm test` passed 427 tests with 1 opt-in NATS skip and
  0 failures. No rebind was required.

- 2026-10-28 overlay TUI shell (slice 1): `/manifold` now opens a custom overlay
  when the host supports `ctx.ui.custom`; the select prompt remains the fallback
  for RPC/test hosts. Status header, action list, selected detail and key legend
  render width-clamped; the action → run → reopen loop is unchanged. New
  `tests/tui-overlay.test.ts` (4 tests) covers widths 32/64/100, selection,
  Enter/Esc, single-shot close, empty view and fallback. `npm run check` passed;
  `npm test` passed 430 tests with 1 opt-in NATS skip and 0 failures. Limitation:
  Inspect/Activity/Settings tabs are deferred; no live visual/keyboard run yet.

- 2026-10-28 overlay opacity fix: the first shell returned variable-width lines, so
  background content showed through in a real side-agent pane. `renderOverlay` now
  draws a full box and pads every line to exactly the overlay width
  (`visibleWidth`), keeping the closing border when the terminal is short. The
  overlay test now asserts exact width at 32/64/100 columns plus the box edges.
  `npm test` 430 tests, 429 pass, 1 opt-in NATS skip, 0 fail; `npm run check`
  passed. Limitation: verified by deterministic render tests, not a second live
  visual capture.

- 2026-10-28 full-power live test (owner-directed, executed **PASS**): 2 PMs + lead,
  two engineering teams and four observers on 15 identities; 6 tabs with max 4 panes
  (2x2); both engineering teams scaled 4→5; 7 assignments, 21 messages and 7 issues
  across workflow/bug/ergonomics/docs from both PMs and all observers. Verifier
  passed 29/29, including seed-repo `node --test` and `npm run build`. Evidence:
  `tests/live/11-full-power/verified.json` and `root/evidence/`. Harness note: the
  runner was edited while executing, so the stop prompt aborted the shell; panes and
  evidence were intact and the verifier was run after closing tabs. No live project
  configuration, commit, push or deployment was touched.

- 2026-10-28 full-power findings (slice A): `team.scale launch` now defaults a missing
  profile from the template slot for the requested role (and refuses with the field named
  when none exists); `help issue.open` returns `requiredByCategory`; `peers` adds
  `canSendTo`/`canReceiveFrom` with the old fields as aliases; `now` returns up to five
  `pendingMessages` (id, sender, conversationId, kind, createdAt). New regression:
  `tests/team-scale-profile.test.ts`; extended `tests/agent-ergonomics.test.ts`.
  `npm run check` and the full suite passed.

- 2026-10-28 observer project assignment visibility (C): added optional role permission
  `readProjectAssignments` (default false) and `scope:"project"` on
  `org.assignments`/`org.list`. Non-owners receive a redacted summary
  (id, task, team, assigner, assignee, state, nextAction, timestamps); goal, acceptance,
  exclusions, claims and evidence are never returned. Owners retain full records;
  `now` uses project scope when permitted and falls back to self on `DENIED`.
  The full-power observer profile and brief now use project scope. Test:
  `tests/agent-ergonomics.test.ts` (observer project view, worker denied, redaction,
  org.list and now). Full suite and check passed.

- 2026-10-28 team rooms slice 1 (executed, deterministic): schema v4 additive
  migration; `rooms`, `room_messages`, `room_deliveries`, `room_readers`,
  `room_operations`; `RoomService` post/read/ACK/prune; `room.post`/`room.read`
  protocol; one message plus per-member deliveries; atomic capacity check;
  idempotent post and ACK receipts; closed-room reads; owner oversight; room
  retention cap with unread deliveries retained. `tests/rooms-core.test.ts` (6
  tests) and migration/version expectations updated. Full suite and check passed.
  Not yet: inbox/attention/transport union, team policy/reader grants, TUI.

- 2026-10-28 team rooms slice 2 (executed, local): `inbox` exposes unread room
  deliveries as `roomItems`; `status.pending` and `now.pending` include room
  deliveries; `now.pendingRooms` lists the first five; `observe` marks room
  deliveries observed and returns a combined DM/room revision for the 1-second pump.
  ACK clears the room delivery. Tests: `tests/rooms-core.test.ts` extended with
  inbox/status/now/observe/ack coverage. Full suite/check passed. Deferred: per-member
  NATS publication hint, team policy/reader grants, TUI.

- 2026-10-28 team rooms slice 3 (executed): template `room` policy
  `forbidden|optional|required`; `team.compose room?: boolean` (required creates,
  forbidden rejects, optional defaults off); principal/owner `team.room` open/close;
  `room.grant`/`room.revoke` read-only reader grants with an eight-grant cap;
  retire/archive close rooms; `org.teams` exposes each team's room and `whoami`
  lists memberships/grants. Profile composition carries the template policy.
  `tests/team-room-policy.test.ts` (4 tests) covers policies, toggle, grants,
  scale membership, retire closure and views. Full suite/check passed. Deferred:
  per-member NATS hint, TUI, full-power rerun.

- 2026-10-28 team rooms slice 4 (executed, deterministic): the Manifold TUI now
  exposes a Messages action that lists team rooms, previews recent messages, posts
  and acknowledges through the same Store and room service as agents. Observers
  with read grants can read; posting is denied unless the bound identity is an
  active member. `tests/tui-messages.test.ts` drives a post and ACK through a fake
  TUI context. Full suite/check passed. Deferred: per-member NATS hint and the
  full-power rerun.

- 2026-10-28 team rooms slice 5 (executed, live): the full-power harness ran 17
  agents in four teams, both engineering teams at the six-member cap, and passed
  all 40 verifier checks. Each room carried an architect design message and a
  reviewer findings message; both review assignments reached `completion_sent`;
  all eight observer read grants were active with no observer room deliveries.
  Six issues covered workflow, bug, ergonomics and docs. A first run exposed
  premature completion (PM reports accepted while reviews were still `assigned`);
  the PM/lead gate now requires reviewer room findings and review completion before
  final acceptance. Seed repo tests/build passed.

- 2026-10-28 workflow defects from the full-power issue set (executed): six filed
  reports collapsed to three root causes. (1) Room-grant discovery: `whoami.rooms`
  now documents that it lists rooms available through membership or a grant and
  `[]` does not mean no project rooms; `room.read` denial points to
  `org.teams[].room` and the grant lifecycle. (2) Scope wording: help and the live
  operator brief now state that only `org.assignments` accepts `scope`, while
  `org.teams`/`org.tasks` are unscoped. (3) Dependency-blocked assignment: `assign`
  now accepts a pending task with no terminal-blocked dependency, freezes its deps,
  and returns `waiting:true` with `nextAction:"wait"`; `report` is refused until
  promotion sends the dependency-ready notice and clears waiting. Focused tests
  cover pre-assignment/promotion, help notes, the room denial and frozen deps.
  Full suite/check passed.

- 2026-10-28 TUI live message feed and attention recovery (executed, deterministic):
  the human Messages screen now renders a live feed with **All**, **Unread**,
  **DMs** and per-room filters; it refreshes every second, preserves selection,
  ACKs the exact selected unread delivery, and posts only from a room filter.
  The attention path now distinguishes a sent notice from processed mail: after an
  idle settled turn with unread revision still present, it re-notifies with
  exponential backoff; the live unread check prevents a reminder after the inbox
  has drained. Tests: `tests/tui-feed.test.ts`, extended `tests/tui-messages.test.ts`
  and `tests/sessions.test.ts`. Full suite/check passed. Live full-power rerun
  remains pending.

- 2026-10-28 full-power rerun (executed, FAIL 39/40): all loading, rooms, observer,
  issue and seed-repo checks passed, but review completion did not. `rev-a` stopped
  after posting PASS findings; its retry failed; a replacement assigned to `eng-6`
  reached `reported`; the lead nevertheless touched `lead-done`. The verifier also
  counted failed historical review attempts, so the oracle needs an attempt-aware
  rule. This exposed the sent-notice-versus-processed gap now covered by the
  attention retry and the TUI live-feed work above. Live rerun pending.

- 2026-10-28 full-power rerun 2 (executed, PASS 40/40, 352s): both engineering teams
  reached six members, both reviews reached `completed`, both rooms carried
  architect/reviewer messages, all eight observer grants were present with zero
  observer deliveries, six issues covered four categories, and the seed tests/build
  passed. The attempt-aware review oracle evaluates the latest review per team while
  still rejecting a replacement that only reaches `reported`. This validates the
  attention retry and live filtered-feed changes in the full harness.

- 2026-10-28 six latest full-power issues (executed): room grants/revokes now write
  one durable control message to the grantee (replay-safe), fixing silent access
  changes; task reads expose the active assignment's `assignee` without creating a
  second owner; claim errors include project-relative path examples and conflict
  details. Regression tests cover grant/revoke notices and replay, task owner
  visibility, and absolute/conflicting claims. Full suite/check passed; live rerun
  not claimed.

- 2026-10-28 final full-power verification after the six issue fixes (executed,
  PASS 40/40, 379s): six-member engineering teams, both reviews completed, both
  rooms carrying architect/reviewer messages, 8 room-grant control notices, 8
  observer grants with no observer deliveries, and seed tests/build passing. The
  attempt-aware review oracle evaluated the latest attempt per team. This verifies
  the room-grant wake, task-owner projection and claim-diagnostic changes in the
  full harness.

- 2026-10-28 final access/capacity/phase fixes (executed, deterministic): added
  `ROOM_NOT_FOUND`/`ROOM_NOT_GRANTED` and `whoami.roomAccess`; grant notices are
  documented in inbox/now; `org.teams[].assignmentCapacity` exposes active/max and
  `assign` cap errors name blocking assignment ids; `org.phases` without
  `assignment` fails with a clear read-contract error before send-schema fallback.
  Regression tests updated. Full suite/check passed. Live rerun pending.

- 2026-10-28 final post-fix full-power rerun (executed, PASS 40/40, 427s): both
  six-member teams, completed reviews, room design/review traffic, 8 grant notices
  and seed tests/build passed. The agents still filed six new friction issues:
  `org.teams[].room` is an object rather than a room id; project-assignment docs
  overstate the permission gate; feature id lifecycle is undocumented; `task.create`
  and PM project reads need clarity; observer room access has no request/pending path;
  unknown-field validation text is generic. These are separate open reports, not
  failures of the three fixed root causes.

- 2026-10-28 new run-2 issue fixes (implemented, deterministic): room-id guidance
  now says `org.teams[].room.id`; `room.request` gives a non-member a durable
  request path and requester/principal control notices; task/feature docs define
  `feature` as a free-form label with no registry; project-scope assignment docs
  state `DENIED` without `readProjectAssignments`; unknown top-level request fields
  are rejected with the field and op named. Focused/full suite pending.

- 2026-10-28 run-2 follow-up corrections (implemented, deterministic): room guidance
  points at `org.teams[].room.id`; `room.request` adds a durable request-to-principal
  path with requester confirmation; feature is documented as a free-form task label
  with no registry; project assignment scope remains permission-gated and the
  full-power PM profile is granted project reads; unknown top-level fields now name
  the field and op. Focused/full suite pending.

- 2026-10-28 run-3 full-power (executed, PASS 40/40, 501s): both reviews completed,
  both rooms active, 8 grant notices and 10 room-request notices. The run still filed
  six new reports: whoami room-access docs; requested-room state; room.read throwing
  versus ok:false; task.create deps visibility; task.create no team/assignee binding;
  and read-only observers receiving no delivery/attention for new room messages.
  Several are product-design choices (assignment authority, read-only readers),
  not regressions. Full suite/check pass.

- 2026-10-28 run-3 follow-up corrections (implemented, deterministic): requested
  rooms are visible as `roomAccess: requested`; read-only observers receive a control
  notice for each new room message; `task.waitingOn` exposes unfinished deps while
  `blockedBy` stays terminal; `task.create` is documented as definition-only;
  `room.read` denial is documented as throwing with stable codes; unknown request
  fields name the op and property. Focused/full suite passed; live rerun pending.

- 2026-10-28 run-4 full-power (executed, PASS 40/40, 412s): both reviews completed,
  8 grant notices, 10 room requests and 96 observer message notices. Seven new
  reports were filed: team.scale one-member calls; no assignment-claim release;
  design path claim blocking implementation; room.request CONFLICT when already
  granted; room.read after cursor undocumented; room.read missing the cursor it
  requires; and ROOM_NOT_GRANTED naming an absent grant notice. Full suite/check
  passed; the new reports remain open.

- 2026-10-28 real-bug-only pass (implemented, deterministic): room reads now return
  per-item `sequence` cursors and `next` uses the last returned sequence, so
  pagination cannot skip/duplicate; `room.request` is idempotent for already
  granted/requested access (returns the current access state instead of CONFLICT).
  Tests cover 3-message pagination and request replay. Design-gap reports (claim
  release, scale batching, task create binding, room.read throw style) were not
  changed. Full suite/check passed (460 tests, 459 pass, 1 opt-in NATS skip).

- 2026-10-28 three expert reports (implemented, deterministic): template validation
  rejects conflicting launch profiles for multiple slots of one role; finalize docs
  state accept omits rationale and the two-phase finalize/complete/finalize contract;
  assignment conflict errors name the blocking assignment id, state and team.
  Regression tests added. Full suite/check passed (461 tests, 460 pass, 1 opt-in NATS skip).

- 2026-10-28 release tooling (implemented, deterministic): `bun run release
  patch|minor|major [--push]` preflights a clean tree, runs check/tests, updates
  package and lock versions, prepends a conventional-commit changelog, commits
  `chore(release): vX.Y.Z`, and creates an annotated tag. Push is opt-in only.
  Version/changelog unit tests added.

- 2026-10-28 system map UX (implemented, deterministic): replaced the static select
  with a live overlay defaulting to Active teams, with All/Retired filters, scrolling
  team list, selected-team detail, room membership and `[`/`]` detail scroll.
  Retired/archived teams no longer dominate the default view. Tests cover filtering,
  selection and close behavior.

- 2026-10-28 interactive Profiles TUI (implemented, deterministic): the Profiles
  action now opens a status-aware submenu for status/list, use/switch with
  confirmation, add, clone, update, remove, recover and GC. It calls the existing
  `createProfileCommand` path, so trust, live-binding, journal, lock and rebind
  guards remain authoritative. Tests cover status, switch confirmation and Back.
  Full suite/check passed.

- 2026-10-28 MAN-1 hub liveness (implemented, deterministic): hub templates now
  require the converger role to have `mayAssign`; assignment to a hub team is
  refused unless the actor holds the converger role, so an assigner can never
  create work it cannot finalize. The guard applies to stored/phase hub topologies;
  existing PM and hub fixtures were updated to conform. Regression tests cover
  invalid converger permission, non-converger assignment refusal, and valid
  converger assignment/finalization. Full suite/check passed.

- 2026-10-29 policy generations and rebind preflight (implemented, deterministic):
  schema v5 adds `metadata.policy_generation`, `attempts.policy_generation` and
  `policy_rebinds.from_generation/to_generation` through the additive v1-v4
  migration path. A rebind may now proceed with idle live attempts when there are
  no active assignments, unreleased claims, pending/uncertain launches or waiting
  expectations, and every live bound agent remains declared. Old-generation
  sessions keep reads, messages, ACKs and room transport; authority mutations
  fail `STALE_POLICY` until restart. Added a read-only `planPolicyRebind` preflight
  and `/manifold rebind {"reason":"...","plan":true}`; normal rebind runs the
  same preflight and refuses named blockers before writing. Evidence:
  `node --test tests/policy-rebind.test.ts tests/rebind-blueprint.test.ts
  tests/team-migration-v3.test.ts` passed 30/30; `node --test
  tests/dependency-failure.test.ts tests/profile-commands.test.ts
  tests/experiment-prepare.test.ts` passed 13/13; full `npm test` passed 467 with
  1 opt-in NATS skip and 0 failures; `npm run check` passed strict TypeScript and
  the 700-line gate. Coverage includes idle-generation rebind, old-session
  messaging plus authority denial, new-binding generation, audit generations,
  active-assignment plan blockers, removed-live-agent rollback, v2->v5 migration
  columns and the bounded query count. Limitation: no live Pi/Herdr rebind probe
  was run; active-work rebind still requires the zero-work boundary, and immutable
  policy snapshots plus sharding remain out of scope for large live fleets.

- 2026-10-29 live generation rebind (executed, passed, bounded): one real Pi
  session was started under Herdr in disposable
  `/tmp/manifold-live/14-rebind-generation` (pane `w9:pHP`, agent `lead`, attempt
  `1319ac39-5d5e-4dcb-9e93-75b80b07919f`). The session exposed Manifold through
  Fabric and used `extensions.manifold` inside `fabric_exec`; there was no native
  `manifold` tool channel in that session. The preflight reported generation 1 ->
  2, `liveAttempts=1`, all capacity counts zero and no blockers. Rebind succeeded
  with `changed=true`. The old session then returned successful `status` and
  `send` (`messageId 26f253b0-f28e-4f30-a5b3-e9085d9c8910`), while `task.create`
  returned `STALE_POLICY`: "This session is pinned to policy generation 1 but
  generation 2 is active; restart the session to receive its authority." After
  closing the pane, the database showed schema v5, metadata generation 2, one
  attempt with generation 1, one durable message, no tasks and one audit row with
  `from_generation=1`, `to_generation=2`, `live_attempts=1`. The pane was closed;
  the real Manifold project was not modified. Limits: one idle agent, no active
  assignment, no Manifold-managed launch, no native-tool channel, and no v3->v5
  migration of the real project.

- 2026-10-29 MAN-2 launch liveness (implemented, deterministic): schema v6 adds
  nullable `attempts.pid` and `attempts.pid_started_at`. The real Herdr launcher
  now starts a detached, unreferenced child and returns `launching`; the launch
  pump observes the exact name+pane, settles `launched`, or moves a missing launch
  to `uncertain` and then `failed` after grace. A reload with the same Pi session
  adopts its attempt; a new session reaps only a definitively dead recorded
  process with a `startup-reaper` audit row; a different live process still gets
  `CONFLICT`. Manual `team.reconcile` remains the exact-identity fallback.
  Evidence: `node --test tests/launch-environment.test.ts
  tests/attempt-recovery.test.ts tests/launch-pump.test.ts` passed 15/15; full
  `npm test` passed 475 with 1 opt-in NATS skip and 0 failures; `npm run check`
  passed strict TypeScript and the 700-line gate. A bounded runtime probe with a
  deliberately slow fake Herdr returned `launching` in 10 ms; the detached child
  finished after the caller exited. A real Herdr probe on a disposable `/tmp`
  project then returned from `team.compose launch:true` in 81 ms with state
  `launching`; the launch pump observed pane `w9:pHQ` and settled `launched`.
  A second real probe exited the caller immediately after compose; the detached
  worker started and its own launch pump settled the row `launched` (pane
  `w9:pHR`), while a new Store process reaped the dead caller's attempt with a
  `startup-reaper` audit. The disposable tabs were closed and no real project was
  modified. Limits: the live caller was a Node Store process, not Fabric; one
  worker, no active assignment and no Manifold-managed team launch.

- 2026-10-29 MAN-2 independent review fixes (implemented, deterministic): an
  independent reviewer returned REJECT on two executed blocking defects. D1: the
  launch pump could overwrite a completed manual reconcile because `settle` was
  unconditional; it is now a compare-and-set on the observed state, and intent
  finalization runs only for a winning update. D2: same-session adoption kept the
  dead pid; adoption now refreshes `pid`/`pid_started_at` and refuses another live
  process holding that session. High-priority findings were also closed: inferred
  pump failures can be corrected by an exact success reconcile while definite
  failures cannot; `requested` rows left by a killed caller age to `failed`;
  `manifold release` now has a raw pre-migration path that ends a stranded attempt
  with the same audit; release replay ignores reaper rows; `launching` does not
  populate observed name/pane; repeated pump diagnostics are deduplicated. Docs
  now state that pane provisioning still performs bounded synchronous Herdr reads.
  Evidence: focused recovery tests 19/19; full `npm test` passed 482 with 1
  opt-in NATS skip and 0 failures (483 total); `npm run check` passed. Limits:
  no second live Fabric-deadline probe was run; short synchronous pane reads and
  persistent Herdr observation failures remain bounded-but-blocking. The second
  independent review then returned APPROVE WITH RISKS; its inferred-vs-definite
  finding is addressed by stored `failure_source`, and requested-row provisioning
  is guarded by `claimed_at` plus pane/state checks. A final re-review returned
  APPROVE after the multi-row claim fix; its only remaining item was a stale
  launch-state diagram, now corrected.

- 2026-10-29 MAN-3 idle wake retry (implemented, deterministic): `Attention.send`
  previously advanced `announced` and cleared the reminder gate; only an
  `agent_settled` event re-enabled reminders. If the idle custom notice did not
  start a turn, no settle event ever arrived and the pump's repeated `observe`
  calls never retried — the pending count stayed visible indefinitely. The
  reminder gate is now based on `reminderAt` and backoff alone, so an idle pending
  notice is retried by the one-second pump even without `agent_settled`; newer
  mail still immediately resets the backoff, and a transient zero revision cannot
  replay old mail. Evidence: `tests/sessions.test.ts` 6/6 including the new
  no-settle retry case; `node --test tests/sessions.test.ts
  tests/attention-keypress.test.ts tests/attention-recovery.test.ts
  tests/assignment-attention.test.ts` passed 19/19; full `npm test` passed 483
  with 1 opt-in NATS skip and 0 failures (484 total); `npm run check` passed.
  Limits: no live idle-Pi repro was run; explicit `attention.wake` and a
  no-turn stall escalation remain unimplemented. If Pi reports `isIdle=false`
  forever or silently loses every custom wake, retries alone will not force a
  turn.
