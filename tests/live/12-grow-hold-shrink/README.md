# 12-grow-hold-shrink — elastic growth, a killed worker, recovery and shrink (live)

## Method (live)
One prompt: the lead composes a crew of three with `launch:true`, creates a task and assigns it to
w1. The operator then **closes w1's pane** (real session kill). A second prompt makes the lead
fail w1's assignment, create a replacement task and assign it to w2, remove w1, cancel the
replacement, then drain and retire the team.

## Success criteria (verify.ts)
1. A crew team grew to three members and reached `retired`.
2. The killed worker's `left_at` is set.
3. History records `created`, `scale_remove`, `drained`, `retired`.
4. The hold: w1's assignment is `cancelled` and the recovery was assigned to w2.
5. No live attempt remains after the panes close.
