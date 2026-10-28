# 02-activation-connect — connect before active, refuse when unreachable, refuse a duplicate identity

## Live delta
Real TCP connect and a process-level bind refusal: (a) a pane with the broker reference becomes
`connected`; (b) a closed endpoint is refused **without an attempt**; (c) a second pane with the
same agent id is refused by the live-attempt rule. The unit suite proves the same branches with
stubs; this proves the operator-visible behaviour.

## Preconditions
- Broker on 127.0.0.1:4222.
- Case (a)+(c): tab created with `--env MANIFOLD_NATS_SERVERS=nats://127.0.0.1:4222`.
- Case (b): separate tab with `--env MANIFOLD_NATS_SERVERS=nats://127.0.0.1:1`.
- Roots: `root/` (a,c) and `root-unreachable/` (b), each fresh.

## Shape
One lead pane per case (`--manifold-agent lead`), model deepseek/deepseek-flash, thinking low.
Case (c) starts a second pane with the same agent id and a distinct `--session-dir`.

## Steps
1. `node tests/live/02-activation-connect/prepare.ts`
2. (a) tab with env → start lead → prompt `manifold status` once → capture `logs/lead.txt`.
3. (b) tab with the closed endpoint → start lead → capture `logs/lead.txt`.
4. (c) in (a)'s root, start a second `lead` pane with its own session dir → capture `logs/duplicate.txt`.
5. `node tests/live/02-activation-connect/verify.ts`; close both tabs.

## Success criteria
1. (a) status reports `"transport":"connected"`, no `degraded`.
2. (a) exactly one live attempt for `lead`.
3. (b) `TRANSPORT_DEGRADED` mentioning unreachable/timeout.
4. (b) zero live attempts.
5. (c) the duplicate pane reports CONFLICT/already bound/INACTIVE.
6. (c) still exactly one live attempt for `lead`.

## Failure signals
- Activation succeeds with `degraded`; an attempt on the unreachable case; two live attempts for
  the same agent.

## Cleanup
Release/close both tabs; roots are disposable and git-ignored.

## Non-goals
No team, no messaging, no observer.
