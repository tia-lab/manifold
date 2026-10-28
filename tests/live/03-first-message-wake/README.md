# 03-first-message-wake — the first message reaches a team and wakes it

## Live delta
The headline: an operator prompt to the lead, the lead's Manifold `send`, the real NATS hint, the
PM's attention wake, fetch, process and ACK. Only real panes prove the wake path; the unit suite
proves the durable rows.

## Preconditions
- Broker on 127.0.0.1:4222; tab created with `--env MANIFOLD_NATS_SERVERS=…`.
- Fresh root with `teams`, agents `lead` + `worker1` (the PM), and the `observer`.
- Herdr workspace `w9`; tabs `live-03` (lead + launched worker) and `live-03-obs`.

## Shape
Lead pane started by the runner; the lead composes `pipeline` size 2 with `launch:true`, so
Manifold launches the worker pane. Observer pane in its own tab.

## Steps
1. `node tests/live/03-first-message-wake/prepare.ts`
2. Start lead and observer; prompt the lead once to compose with launch:true.
3. Wait for the worker pane to bind; prompt the worker `/manifold-pause`.
4. Operator prompt to the lead: send the goal (marker `LIVE-T2-GOAL-7421`) to `worker1`.
5. Snapshot the paused window to `root/logs/paused.json` (published / processed / acks).
6. Prompt the worker `/manifold-resume`, then fetch the inbox and ACK the exact id.
7. `node tests/live/03-first-message-wake/verify.ts`; drain + retire the team; close the tabs.

## Success criteria
1. Exactly one goal message row.
2. `published_at > 0` (reached the broker).
3. `observed_at > 0` (recipient pump observed it).
4. `processed_at > 0` after resume.
5. Exactly one ACK for the exact message id.
6. Paused snapshot: published > 0, processed = 0, acks = 0.
7. The worker session log contains the goal body and an `ack` call.

## Failure signals
Accepted-but-never-delivered; a wake without processing; an ACK without the body; more than one
goal row or ACK.

## Cleanup
Drain → retire the team, close only the two test tabs; the root is disposable.

## Non-goals
No archive (test 06), no crash injection (test 08).
