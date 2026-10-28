# 03-first-message-wake — the first message reaches a team and wakes it

## Live delta
The headline: an operator prompt to the lead, the lead's Manifold `send`, the real NATS hint, the
PM's attention wake, fetch, process and ACK. Only real panes prove the wake path; the unit suite
proves the durable rows.

## Preconditions
- Broker on 127.0.0.1:4222; tab created with `--env MANIFOLD_NATS_SERVERS=…`.
- Fresh root with `teams`, agents `lead` + `worker1` (the PM), and the `observer`.
- Herdr workspace `w9`; tabs `live-03` (lead + launched worker) and `live-03-obs`.
- **No external DB opens while panes run** (see tests/live/README.md rule 2): during the run we
  capture in-pane output and runner timestamps; the durable rows are read after the panes close.

## Shape
Lead pane started by the runner; the lead composes `pipeline` size 2 with `launch:true`, so
Manifold launches the worker pane. Observer pane in its own tab (no outbound route, no DB access
during the run).

## Steps
1. `node tests/live/03-first-message-wake/prepare.ts`
2. Start lead and observer; prompt the lead once to compose with launch:true.
3. Wait for the worker pane to bind; prompt the worker `/manifold-pause`.
4. Operator prompt to the lead: send the goal (marker `LIVE-T2-GOAL-7421`) to `worker1`.
5. Wait for the lead's `send` result in its pane; write `root/logs/resume-at.txt` immediately
   **before** the next step.
6. Prompt the worker `/manifold-resume`, then fetch the inbox and ACK the exact id with
   `requestId live-t2-ack`.
7. Prompt the worker `{"op":"org.teams","limit":10}`; capture its pane to
   `root/logs/worker-teams.txt` (cross-process proof).
8. Close the test tabs; wait for **0** processes holding the root DB
   (`tests/live/fds.sh 03-first-message`); run
   `node tests/live/03-first-message-wake/verify.ts`.

## Success criteria (match verify.ts)
1. Exactly one goal message row.
2. `published_at > 0` (reached the broker).
3. `observed_at > 0` (recipient pump observed it while paused).
4. `processed_at > 0` and `processed_at >= resumeAt` (verify records these as two results;
   together they prove the message was processed only after resume).
5. Exactly one non-sender `operations` row for the exact message id.
6. The worker's in-pane `org.teams` capture shows the team (second process sees it).
7. The worker session log contains the goal body and an `ack` call.

## Failure signals
Accepted-but-never-delivered; a wake without processing; an ACK without the body; more than one
goal row or ACK; processed before `resumeAt`.

## Cleanup
Close only the two test tabs and the launcher's team tab; the root is disposable.

## Non-goals
No archive (test 06), no crash injection (test 08).
