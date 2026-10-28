# 11-full-power — full-power live test

Owner-directed final integration test. 20-minute **active** window; setup and teardown
outside the clock. Disposable root under `/tmp/manifold-live/11-full-power/root`.

## Topology (17 launched agents; 19 declared)

| Team | Principal | Members | Thinking |
| --- | --- | --- | --- |
| `pm` | lead | lead, pm-1, pm-2 | high |
| `eng-a` → scale ×2 | pm-1 | arch-a, eng-1, rev-a; + two free engineers = 6 | low |
| `eng-b` → scale ×2 | pm-2 | arch-b, one engineer, rev-b; + two free engineers = 6 | low |
| `observers` | lead | obs-1 … obs-4 | high |

Model: `deepseek/deepseek-flash`. Launch profiles enforce high for lead/PMs/observers
and low for architects/engineers/reviewers.

## Problem

A pre-seeded **durable job queue** repo under `root/repo`:

- `JobQueue`: enqueue/dequeue visibility timeout, ack, fail/backoff, persistence.
- HTTP API: POST /jobs, GET /jobs/:id, POST /jobs/:id/ack.
- CLI skeleton.
- Failing acceptance tests: `node --test test/queue.test.js test/api.test.js`.

PM-1 owns eng-a (queue core + API); PM-2 owns eng-b (visibility/retry + server/CLI +
integration). Lead defines the contract and runs final acceptance. Each PM and each
observer files at least one structured Manifold issue.

## Run

```bash
bash tests/live/11-full-power/run.sh
# optional shorter mechanics probe:
BUDGET=300 bash tests/live/11-full-power/run.sh
```

The runner:

1. verifies the loopback NATS broker and Herdr workspace `w9`;
2. creates a fresh root and starts the lead pane with high thinking;
3. sends one operator prompt; the lead composes `pm` and `observers`, PMs compose
   room-enabled `eng-a`/`eng-b`, create design/review work, and scale both 4→6;
4. captures Herdr tab/agent JSON at initial, scaled and final states;
5. stops at `BUDGET` (default 1200s), closes tabs and runs `verify.ts`.

## Success criteria

- Four teams; both engineering teams loaded to 6; 17 identities/attempts, ≥15 launches.
- ≥6 assignments; design and review tasks assigned to each architect/reviewer.
- A design message from each architect and review findings from each reviewer in the team room.
- Both rooms readable by all four observers through explicit grants, with no observer deliveries.
- ≥4 assignments and ≥10 messages.
- ≥4 valid issues across ≥3 categories, with a PM and an observer reporter.
- Six tabs; max four panes per tab (2x2); scaling adds the two engineers without violating the grid.
- Lead prints `LIVE-11-DONE`.
- Seed repo `node --test` and `npm run build` pass.

## Evidence

`root/evidence/`: tab/agent JSON snapshots, per-agent logs, `panes.txt`.
`verified.json` and `verify-out.json` hold the verdict. Historical runs are not
rewritten.

## Result — 2026-10-28 (executed, passed)

- Latest rerun after the six issue fixes: **40/40** checks, active run **412s**;
  both engineering reviews reached `completed`, with 8 room-grant notices, 10
  room-access requests and 96 observer message notices. The agents still filed seven
  new friction reports (scale batching, claim release/overlap, room.request idempotence,
  room.read cursor docs/omission, and grant-notice timing).
- Earlier run: 40/40, 366s. An intermediate rerun was 39/40 after reviewer sessions
  stopped; its replacement review only reached `reported`. The attempt-aware review
  rule now evaluates the latest attempt per team, and the attention retry covers
  idle unread mail.
- Teams: 4 — `pm` 3, `eng-a` 6, `eng-b` 6, `observers` 5.
- 17 identities, 6 assignments, 40 messages; both rooms carried architect design
  messages and reviewer findings.
- All eight observer grants were active; observers received zero room deliveries.
- 6 issues across 4 categories (workflow, bug, ergonomics, docs); every PM and all
  four observers filed at least one.
- Maximum four panes per tab; both six-member engineering teams produced
  `1-of-2`/`2-of-2` overflow tabs.
- Seed repo `node --test` (9 tests) and `npm run build` passed.

The first rerun exposed a completion-order defect: PMs reported and the lead closed
after 192s while both review assignments were still `assigned`. The fixed gate
requires PMs to wait for a reviewer room post and review completion, and requires
the lead to read both rooms and review assignment states before final acceptance.

## Limits

Observers do not see private peer messages; they use phase digests and org reads.
Observers are granted `readProjectAssignments: true`, read `org.assignments` with
`scope:"project"` (redacted summary), and receive explicit read-only room grants.
Manifold's live project config is not modified. The test does not commit or push.
