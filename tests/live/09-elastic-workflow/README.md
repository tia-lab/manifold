# 09-elastic-workflow — compose from a pool, grow to the cap, shrink

## Live delta
Real agents doing the elasticity workflow: two crews composed from one declared pool (the lead
specialist is shared), a scale-add that launches a pane, an over-cap add that must be refused,
and a scale-remove that closes the pane. The unit suites cover the same rules in one process.

## Method
One operator prompt to the lead (operator.txt); observer pane ACKs any self-reports; verifier
reads the durable rows after all panes close (SELECT-only, `PRAGMA query_only=ON`).

## Success criteria (verify.ts)
1. Two `crew` teams exist; A has 3 members, B has 2 after the shrink.
2. History: 2 `created`, at least one `scale_add` (the launched grow) and one `scale_remove`.
3. The removed agent's `team_members.left_at` is set in B.
4. At least 4 launches recorded (A two workers, B one, the added one).
5. All attempts ended after cleanup (no live attempt left).
6. The lead's session log contains the cap refusal (`slot is full` / `Too many team members` / `LIMIT`).

## Run
`node tests/live/09-elastic-workflow/prepare.ts`, start lead + observer in a `live-09` tab with
`MANIFOLD_NATS_SERVERS`, send operator.txt once, then `verify.ts`.
