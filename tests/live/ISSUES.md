# Live test run — issues and improvements

Run: 2026-10-28 · HEAD 5057b9e · workspace w9 · broker 127.0.0.1:4222
Scope: the eight live tests approved in /tmp/plan-live-tests-5.md. Status: **stopped at T2**.

## Results so far

| Test | Result | Evidence |
| --- | --- | --- |
| 01 broker-refusal | **PASS** 5/5 | `0 attempts / 0 teams`; pane text `TRANSPORT_DEGRADED` naming `MANIFOLD_NATS_SERVERS`; `verified.json` |
| 02 activation-connect | **PASS** 6/6 | `"transport":"connected"`; unreachable endpoint refused with no attempt; duplicate `lead` refused CONFLICT with one live attempt |
| 03 first-message-wake | **BLOCKED** | `evidence.md` — compose success + launched pane, but the team/launch rows were invisible to every external connection until the panes closed |

## L1 — P1 candidate: committed org rows are invisible to other processes while panes run

**Observed.** `team.compose {launch:true}` returned success and the launcher created the worker
pane. During the run, external connections to the project DB (read-only **and** read-write, incl.
`wal_checkpoint(PASSIVE)`) saw `teams=0 launches=0 attempts=3`. After all panes closed:
`teams=1 launches=1 attempts=0`, same file, same project id. No DB on disk contained the team id
while the panes were alive.

**Why it matters.** The product's model is several independent Pi processes sharing one project
DB. If a committed team/launch is unreadable by another process until the writer exits, then
coordination facts (teams, assignments, phases) may be invisible to peers at the moment they act.
If instead this is an artifact of the test harness (root deletion under live panes; stale
`-wal`/`-shm`), it still invalidates any live test whose verifier reads the DB during the run.

**Evidence.** `tests/live/03-first-message-wake/evidence.md`; team id
`d650baab-d609-421f-bc94-5d2cc73a3751`; tab `team-pipeline-d650baab`; DB counts before/after.

**Next step.** Isolate with two plain Node processes on a scratch root (Store A writes,
Store B reads; B started before and after the write), no Pi/Herdr. Then decide whether this is a
product defect or a harness rule (never delete a root under live panes; verify only through a
connection that sees the WAL).

## L2 — harness: a root must never be deleted under a live pane

Earlier attempts reset `tests/live/03/root` while panes still held it; `/proc/*/fd` showed
`-wal`/`-shm` as `(deleted)`, and later writes from those panes were unrecoverable. The runner
must close tabs, wait for **all** processes to release the root (`handles=0`), and only then
rebuild. This is now a rule in the runner; it cost two failed attempts.

## L3 — harness: verify with a normal SELECT-only connection

`node:sqlite` `{ readOnly: true }` did not reliably observe live WAL frames; the verifiers now
open a normal connection and only issue SELECTs (documented in each verify.ts). Re-check after
L1 is understood.

## Pending
Tests 04–08 (liveness, whoami, archive, denials, crash/release) are not run: the run stopped at
the first blocked test, per the plan's rule. T2 must be resolved first, because every later test
reads shared state while panes are live.
