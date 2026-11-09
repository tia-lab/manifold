# 15-priority-interrupt — permissioned, rationed, audited priority mail (live)

Pillar 1: a priority send is a normal immutable message row with a flag, it requires the
canInterrupt capability, it writes one append-only audit row with a mandatory reason, and it
surfaces through the existing follow-up notice — it never forces a stopped session to run.

## Method (live)
One lead prompt: compose the crew team with launch:true, then send a PRIORITY message to w1
(priority:true plus a reason). A second prompt asks w2, whose role has no canInterrupt, to attempt
a priority send: it must be DENIED. Both w1 and w2 are live panes, so the DENIED is a real
session-path refusal, not a store-only check.

## Success criteria (verify.ts)
1. priority_sends holds exactly one row: sender=lead1, recipient=w1, with a non-empty reason.
2. The delivered messages row to w1 carries priority=1, and it is the audited message id.
3. w2 priority attempt was refused DENIED naming canInterrupt (its session log), and wrote no
   priority_sends row.
