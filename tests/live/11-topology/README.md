# 11-topology — hub converger authority (live)

## Method (live)
A hub team in real panes: the lead composes `hub` size 3 with `launch:true`, assigns a task to
w1; w1 reports; the lead (converger) finalizes. Then w2 (a plain member) assigns a task to the
lead, the lead reports, and w2's finalize is refused.

## Success criteria (verify.ts)
1. A hub team is active.
2. The converger assigner finalized its assignment (`finalized`/`completion_sent`).
3. The non-converger finalize was denied and the assignment stayed `reported`.
4. The denial names the hub rule in the non-converger's session log.
