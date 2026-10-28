# 11-full-power — full-power live test

Owner-directed final integration test. 20-minute **active** window; setup and teardown
outside the clock. Disposable root under `/tmp/manifold-live/11-full-power/root`.

## Topology (15 launched agents)

| Team | Principal | Members | Thinking |
| --- | --- | --- | --- |
| `pm` | lead | lead, pm-1, pm-2 | high |
| `eng-a` → scale | pm-1 | arch-a, eng-1, rev-a; + eng-5 | low |
| `eng-b` → scale | pm-2 | arch-b, one engineer, rev-b; + eng-4 | low |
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
   `eng-a`/`eng-b` and scale `eng-a` 4→5;
4. captures Herdr tab/agent JSON at initial, scaled and final states;
5. stops at `BUDGET` (default 1200s), closes tabs and runs `verify.ts`.

## Success criteria

- Four teams, eng-a scaled to 5, 15 identities/attempts, ≥12 launches.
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

- Verifier: **29/29** checks.
- Teams: 4 — `pm` 3, `eng-a` 5, `eng-b` 5, `observers` 5.
- 15 identities, 14 launches, 7 assignments, 21 messages.
- 6 tabs; maximum 4 panes per tab (2x2). Scaling moved eng-a and eng-b from
  3 to 4 visible panes by adding eng-5 and eng-4.
- 7 issues: workflow 4, bug 1, ergonomics 1, docs 1; every PM and all four
  observers reported at least one.
- Seed repo `node --test` and `npm run build` passed.
- Harness note: the runner was edited while bash was executing it, so the stop
  prompt aborted the shell. All panes/evidence were intact; logs were captured
  manually and the verifier was run after closing tabs. The stop prompt is fixed;
  never edit a running script.

## Limits

Observers do not see private peer messages; they use phase digests and org reads.
Observers are granted `readProjectAssignments: true` and read `org.assignments`
with `scope:"project"` (redacted summary).
Manifold's live project config is not modified. The test does not commit or push.
