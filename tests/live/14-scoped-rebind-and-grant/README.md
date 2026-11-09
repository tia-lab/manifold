# 14-scoped-rebind-and-grant — a scoped fence plus a live member grant (live)

Pillar 2: an additive policy rebind fences ONLY the agent it adds, live sessions keep their
authority with no restart, and a durable member grant adds a capability to a running session.

## Method (live)
1. One lead prompt: compose the crew team with launch:true, create three tasks and assign two of
   them (to w1 and to w2). w1 and w2 are live panes; task3 stays unassigned for the last step.
2. OPERATOR STEP (mirrors closing a pane in test 12) — between phases, with the panes still
   running, add exactly ONE agent to the live config and rebind:

   ```bash
   python3 - <<'PY'
   import json
   path = 'tests/live/14-scoped-rebind-and-grant/root/.pi/manifold/config.json'
   config = json.load(open(path))
   config['agents'].append({'id': 'spare', 'role': 'worker', 'team': 'core'})
   json.dump(config, open(path, 'w'), indent=2)
   PY
   node tests/live/14-scoped-rebind-and-grant/rebind.ts
   ```

   This is an ADDITIVE change: one new agent id, nothing else. The rebind must NOT restart any
   pane and must fence only the added id.
3. Prompt w1 and w2 to report their open assignments (authority ops) with no restart. Both must
   succeed — if either gets STALE_POLICY the criterion failed.
4. Prompt the lead to grant w2 the mayAssign capability, then prompt w2 to assign the spare task.

## Success criteria (verify.ts)
1. policy_fences for the newest generation name ONLY the added agent (spare), classification
   additive — never w1, w2 or lead1.
2. w1 and w2 each produced a post-rebind authority effect: their assignment is reported, with an
   assignment_phases row stamped after the rebind timestamp.
3. member_grants holds the mayAssign grant for w2, and w2 own assignment row exists
   (assigner='w2') — the granted capability took effect.
