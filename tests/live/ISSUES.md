# Live test run — issues and improvements

Run: 2026-10-28 · HEAD 9d4fac1 · workspace w9 · broker 127.0.0.1:4222

## Results — all eight tests pass

| Test | Result | Evidence |
| --- | --- | --- |
| 01 broker-refusal | **PASS 5/5** | real pane; `TRANSPORT_DEGRADED` naming `MANIFOLD_NATS_SERVERS`; 0 attempts / 0 teams |
| 02 activation-connect | **PASS 6/6** | `connected`; unreachable endpoint refused with no attempt; duplicate `lead` refused `CONFLICT` |
| 03 first-message-wake | **PASS 8/8** | one operator prompt; delivered+ACKed in **28 s**; broker timestamps; worker session shows the team (cross-process) |
| 04 assignment-liveness | **PASS 3/3** | dead / unreconciled / pending all distinguished |
| 05 whoami | **PASS 4/4** | human-facing quota `null`, reserve 1, mine-only worker view |
| 06 archive-name | **PASS 4/4** | active vs retired holder texts; archive releases the name |
| 07 actionable-denials | **PASS 3/3** | compose/assign/retire name the governing field |
| 08 crash-release-recovery | **PASS 2/2** | release ends liveness; fail + relaunch + reassign works |
| 09 elastic-workflow | **PASS 7/7** | two crews from one pool, launch on scale-add, cap `LIMIT`, remove succeeds (after the L4 fix) |
| 10 quota-pool | **PASS 5/5 (live)** | PM pane: quota `2/2`; lead pane: ceiling `3 seats`; no team on refusal |
| 11 topology | **PASS 4/4 (live)** | hub team in real panes; converger finalized; non-converger denied with the hub rule |
| 12 grow-hold-shrink | **PASS 5/5 (live)** | crew of 3, w1 pane killed, assignment cancelled + reassigned to w2, w1 removed, team drained/retired |

Labels: 01–03 and 09–12 are **live** (real panes, real agents). 04–08 remain **scripted** (real
Store, no panes) and are the next candidates for live conversion.

04–08 run as scripted agents on real Stores (`tests/live/semantics.ts`, seconds). 01–03 use real
panes. The pane-level kill variant of 08 is not re-run (it needs a live session deliberately
killed); the release/recovery path is.

## Improvements found by running the tests

1. **Prompt-per-step was the whole cost.** One operator prompt + a polling verifier does the T2
   chain in 28 s; six prompts took minutes. All new tests use the one-prompt/one-verifier shape.
2. **Pane readiness.** Prompting before `interactive_ready` silently does nothing; always poll it
   (rule 3b in tests/live/README.md).
3. **Handle check bug.** The first `fds.sh` matched the path fragment on the wrong side, so it
   reported 0 while panes were alive; rebuilding a root under live panes then orphaned their
   `-wal`/`-shm` (commits invisible/lost). Fixed and documented (rules 0–1).
4. **Mount behaviour.** On `/media` the panes' WAL/SHM inodes were unlinked underneath them;
   roots now live under `/tmp/manifold-live` (rule 0).
5. **Verification connection.** `{ readOnly: true }` missed live WAL frames; verifiers use a
   normal connection with `PRAGMA query_only=ON`.

## Not covered

- Observer/ISSUES self-reporting layer: the fast runs used no observer pane; the findings above
  come from the runner and the agents' session logs.
- Real model-vs-model coordination beyond T2 (one message + ACK); multi-assignment workflows are
  covered by the unit suite, not by these live tests.

## L4 — P1: scale-remove of a launched member races its own session shutdown

**Observed in test 09 (real workflow).** The lead composed two crews, scaled B up with
`launch:true` (w4 launched), tried an over-cap add (refused), then removed w4. The removal
returned `CONFLICT: Member release is in progress; wait for its lease.` and never completed:

- `provisioned_panes`: w4 `release_state='planned'`, `release_lease_until` in the future,
  `closed_at` null;
- `attempts`: w4 ended at `…4922148` — **before** the record, because closing the pane fires the
  member's own `session_shutdown` → `Store.release`;
- `teams_history`: `created` ×2, `scale_add` ×1, **no `scale_remove`**;
- `team_members`: w4 `left_at` null, so B still has 3 members.

**Cause.** The record transaction re-plans the member's candidate set and compares it with the
decision plan *including the attempt id*. When the closed session releases its own attempt first,
the re-planned plan has no attempt → `CONFLICT`, the planned intent and its 60 s lease stay
behind, and every retry inside the lease gets the "wait for its lease" message.

**Impact.** A normal elastic scale-down can wedge for a minute and confuse the agent; the agent
cannot tell whether the member was removed. This is the workflow the product is for.

**Fix options (for review).**
A. Record an attempt that ended *during* the close as expected: if the plan's attempt is now
   ended and no *new* attempt exists for the agent, proceed and audit it as ended-by-session;
   a rebound attempt (different id) still refuses.
B. On a record refusal, clear the planned intent and lease (compensating), so a retry is not
   blocked by a dead intent.
C. State the lease expiry in the message (`retry after <time> or the lease is adopted`).

**Retest.** Test 09 must complete the remove: `scale_remove` history, `left_at` set, pane closed,
B size 2.


## L5 — a delegate cannot launch a second crew whose lead slot is the owner role

**Observed (live 10a).** A PM composing a second launched crew got
`LIMIT: No available agent fills template role lead.` The only `lead`-role agent was already a
live launched member of the first crew, so it was excluded from allocation. Declaring a second
`lead`-role agent is (correctly) refused by the one-owner-channel rule:
`INVALID_REQUEST: More than one human-facing agent.`

**Assessment.** The limitation is real but the *fixture* was wrong: the shipped profile gives
team leads their own role (`pm`, `architect`, …), never the human-facing `lead`. The live test
now mirrors that (`delegateLead`) and passes. The **usability gap** remains: the LIMIT message
does not say the candidate is live/owner-channel, and does not suggest reusing the team or
another lead role. An agent will retry the same compose.

**Improvement.** Enrich that LIMIT with the reason ("<agent> is a live member of <team>; reuse the
team or add a role that can fill <role>") and keep the fixture/profile rule explicit in the
skills.

