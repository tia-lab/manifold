# 01-broker-refusal — activation refuses without a broker reference

## Live delta
Only a real pane proves the fail-fast: the process must attempt activation, create the state
database, and stop **before** binding, with the refusal visible to the operator. The unit suite
proves the error path; this proves the operator-visible behaviour and the absence of state.

## Preconditions
- Broker on 127.0.0.1:4222 is irrelevant here: the pane must have **no**
  `MANIFOLD_NATS_SERVERS` (tab created without `--env`).
- Herdr workspace `w9`; tab label `live-01`; one lead pane.

## Shape
One pane: `pi --manifold-agent lead --manifold-root <root> --session-dir <root>/.pi/manifold/sessions/lead`,
model deepseek/deepseek-flash, thinking low. No team, no observer.

## Steps
1. `node tests/live/01-broker-refusal/prepare.ts`
2. Create the `live-01` tab without env, start the lead agent in it.
3. Wait for the activation attempt (bounded 60 s), capture `herdr agent read <pane>` to
   `root/logs/lead.txt`.
4. `node tests/live/01-broker-refusal/verify.ts`; close the tab.

## Success criteria
1. State database exists (activation created it).
2. `attempts = 0` and `teams = 0`.
3. Pane text contains `TRANSPORT_DEGRADED`.
4. Pane text names `MANIFOLD_NATS_SERVERS`.

## Failure signals
- `transport=degraded` with a running project, any attempt row, or a refusal that does not
  name the variable.

## Cleanup
Close the `live-01` tab only; the root is disposable and git-ignored.

## Non-goals
No messaging, no team, no observer.
