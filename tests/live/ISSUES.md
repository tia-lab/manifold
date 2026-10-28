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
