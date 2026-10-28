# Monotykamary repository reuse — survivors-only synthesis

Status: read-only research synthesis. One conditional ADAPT-design recommendation. No external component or framework import, no production change, no implementation permission, and no owner approval is claimed.

## Recommendation

**ADAPT-design (conditional): add an opt-in live-NATS test for the process-exit-at-publication-mark recovery path.** Do not import the upstream failure-lab framework or any repository component. Write a local test only if the live NATS lane is actually maintained and run. If it will not run, do nothing: the existing deterministic tests and code review remain the defensible scope.

This is a test-design recommendation, not a product/UI recommendation. It is worthwhile only as regression coverage for an integration path that current tests exercise only in pieces. The design uses one actual child-process exit at the publication-mark boundary.

## Pinned inspiration

Source-inspected at `let-it-race-examples` commit `f2e203b29fdf4060d49bfbf2f3c866318231c4b2`:

- `labs/failure-observability/lab.ts:42-95` — independent workers, readiness/go IPC barriers, deliberate crash, and broken/safe recovery scenarios.
- `labs/failure-observability/worker.ts:34-36` — the worker performs the external effect, then `process.exit(86)` before local acknowledgement.
- `labs/failure-observability/README.md:20-27,31` — after the crash: one external effect and one pending effect; retry with the same destination key recovers; the broken case changes the destination key and duplicates the effect. The README explicitly limits this to same-host processes, not distributed replicas or network partitions.

Companion upstream test: root `gated-checkout.test.ts:78-92` (not `labs/failure-observability/gated-checkout.test.ts`). It is source-inspected at the pin but not executed, and is not independently verified by the lead.

No upstream code is imported; the pattern is reimplemented for Manifold's own test lane.

## Local gap and current alternatives

Manifold's publication path is: select unpublished messages (`src/storage/schema.ts:4`, `OUTBOX_QUERY`), publish real NATS hints, flush, then mark `published_at` (`src/transport.ts:88-104`). The mark is a public method using `COALESCE` (`src/storage/store.ts:278-285`). If the process stops after a successful flush but before the mark transaction commits, the durable mark remains null and the outbox retains the message. A restarted pump republishes the same hint; observation is idempotent by message id (`src/storage/store.ts:257-264`). Existing recovery design therefore intends a duplicate-hint-safe replay, not a second durable message.

Existing coverage is real but fragmented:

- `tests/transport.test.ts:15-46` — opt-in live Core NATS hint/flush, SQLite observation, and duplicate-hint receiver dedupe.
- `tests/communication.test.ts:69-80` — outbox and intent survive reopen; exact old binding must be reconciled, never stolen.
- `tests/communication.test.ts:93-105` — injected post-commit metadata-read failure returns the accepted reference rather than a false rejection.
- `tests/concurrency.test.ts:10-26` — independent storage-process contention.
- `tests/activation-recovery.test.ts:146-180` — operator release of one crashed attempt, audit/idempotency, and rebind; it does not exercise the publication mark/restart sequence.

No integrated test currently covers: real publish + flush, a mark failure, pump stop/restart, a second identical hint, the `published_at` transition, and exactly one receiver row in one scenario.

## Proposed local test design

Use an opt-in live-NATS lane (the existing `MANIFOLD_TEST_NATS` pattern) and real sender/receiver bindings. The design uses one actual child-process exit at the publication-mark boundary. No production seam is added; the test-only child harness overrides its own `Store.published` before starting its pump.

1. Parent setup: bind the receiver and establish and flush the parent's NATS observation subscription before the child publishes. Source-inspected intended ordering is `src/transport.ts:91-99`: publish hints, await `connection.flush()`, then call `store.published`.
2. Child setup: start a separate sender process with its own Store/binding. Before starting its `NotificationPump`, install a test-only override of that child's public `Store.published` that calls `process.exit(86)` without persisting the mark. Start the pump and send one message. The child exits only after its real flush and before the mark transaction.
3. Observe: the parent collects the first actual NATS hint (same `messageId`/`sequence`) and the child exit code 86. Then a separate reader inspects durable state: `published_at` is null and the outbox retains the message. Hold the receiver ACK until the replay checks finish.
4. Reconcile: release the exact dead attempt through the operator release path; verify the audit row and idempotent replay. The old binding must conflict; bind a replacement only after release.
5. Replay: start a NEW `NotificationPump` from the replacement binding (not a manual republish). Require a second identical hint, a non-null `published_at`, exactly one receiver row, and then ACK through the normal path.

The assertion must observe the real transport hint and the restarted pump; a manual publish or SQLite row count alone is insufficient. No extra negative control is proposed. `src/transport.ts` ignores hint payloads and `Store.observe` reads canonical SQLite rows, so hint identity changes would not test durable duplicate suppression; if a negative control is ever added, it must prevent automatic pump replay and require the missing second hint/`published_at` transition to fail, not import payment-provider idempotency semantics.

## What this would and would not show

Source-inspected: the intended publication ordering is publish → `flush()` → `Store.published` (`src/transport.ts:91-99`), the outbox selects unmarked messages (`src/storage/schema.ts:4`), and the mark uses `COALESCE` (`src/storage/store.ts:278-285`). These are code facts, not executed observations.

Unexecuted observations proposed by this test:

- Would show: after a real hint and a child exit before the mark, the durable mark is null and the outbox retains the message; the operator can release the exact dead attempt; a replacement binding can start a new pump; the receiver sees a second identical hint; the mark transitions once; and the receiver has exactly one durable row.
- Would not show: strict flush-before-mark ordering. The test observes a real hint and an unmarked exit, but it does not instrument transport internals to prove that `flush()` completed before the exit, that NATS received the hint before the crash, that an OS crash or power loss occurred, or that exactly-once delivery holds.
- Strict flush-before-mark ordering remains unproven without additional instrumentation. The child-exit design is a test harness proposal, not evidence that a production process will exit at that boundary.

## Peer corrections

- `research-8` withdrew its earlier hard-blocker/low-likelihood claims: `Store.published` is public (`src/storage/store.ts:278-285`), and `tests/communication.test.ts:93-105` already injects instance methods. No defect is proved. The final recommendation uses a real child-process exit. A broker-free deterministic variant would need a test seam and is deferred. The upstream framework should not be imported.
- Source comparison assignment `24b5ee7e-bfc7-486a-8bd7-0951070a3681` cursor 550 is the accepted comparison provenance for the pinned failure-lab pattern; it is not an executed test.
- The accepted independent challenge (assignment `f14c09d5-cc4d-4e4d-90e8-ca261031c6c0`, corrected report cursor 563/completion 565) is recorded as independent counter-evidence. It did not independently execute or validate this test-design survivor.

## Cost and do-nothing case

Cost: an opt-in broker, a real child-process harness, readiness/barrier logic, bounded flush/worker timeouts, and a live test lane that must be kept runnable. The test is inherently timing- and environment-sensitive; it should not become a default offline requirement.

Do nothing if the live lane will not actually run in CI or operator practice. In that case the existing deterministic tests plus code review cover the known pieces; a live test that is never executed adds maintenance cost without coverage. No measured runtime benefit has been demonstrated.

## Limits

No test was written or run for this synthesis. No defect was reproduced, no performance or reliability gain was measured, and no strict flush-ordering, OS crash, power-loss, or exactly-once claim is made. The recommendation requires separate implementation authorization and a live-lane decision; it does not authorize code changes, dependencies, or integration.

## Primary references

- `https://github.com/monotykamary/let-it-race-examples/tree/f2e203b29fdf4060d49bfbf2f3c866318231c4b2/labs/failure-observability`
- Local: `src/transport.ts:88-104`; `src/storage/schema.ts:4`; `src/storage/store.ts:257-264,278-285`; `tests/transport.test.ts:15-46`; `tests/communication.test.ts:69-80,93-105`; `tests/concurrency.test.ts:10-26`; `tests/activation-recovery.test.ts:146-180`.
