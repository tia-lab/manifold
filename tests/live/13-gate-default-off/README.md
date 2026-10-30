# 13-gate-default-off — the gate is transparent on allow and records a deny (live)

Pillar 5: every coordination mutation goes through one gate; the allow path stays write-free and
a refusal leaves exactly one auditable decision row.

## Method (live)
One lead prompt: the lead composes the pipeline team with launch:true (real panes), sends a
normal message to worker1, creates a task and assigns it to worker1 — all allowed operations. A
second prompt asks worker1 to attempt team.compose, which the worker role does not permit.
Nothing about the allowed path may appear in the gate table, and the refusal must be recorded
exactly once.

## Success criteria (verify.ts)
1. The allowed lead path wrote ZERO gate_decisions rows (actor='lead').
2. worker1's refused team.compose wrote EXACTLY ONE gate_decisions row with verdict='deny' and
   code='DENIED'.
3. The gate was transparent on allow: the message, the task and the assignment rows exist and
   look normal (assigner='lead', state='assigned').
