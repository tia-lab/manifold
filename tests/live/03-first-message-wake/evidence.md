# T2 evidence — 2026-10-28

Project: live_first_message_0f45fe08, root tests/live/03-first-message-wake/root.
HEAD 5057b9e. Broker 127.0.0.1:4222. Workspace w9.

## What happened
- Lead pane w9:p9K + observer w9:p9M started with MANIFOLD_NATS_SERVERS set; both bound.
- Lead prompted with team.compose {template:'pipeline', size:2, launch:true}; it reported success
  and the launcher created tab `team-pipeline-d650baab` with the worker pane.
- While all panes were alive, every external connection (read-only and read-write, including
  `PRAGMA wal_checkpoint(PASSIVE)`) reported: teams 0, launches 0, attempts 3.
- After closing the three test tabs and waiting for the processes to exit: teams 1, launches 1,
  attempts 0, and the team id `d650baab-d609-421f-bc94-5d2cc73a3751` / `pipeline-d650baab`
  appeared in the same file.
- No database on disk contained the team id while the panes were alive (21 files scanned).

## Why this blocks T2
The verifier cannot observe the state the test is about while the system is running, so the
success criteria (message published/observed/processed, ACKs) cannot be evaluated at the moment
they matter. It also raises a product question: separate agent processes share one project DB;
if committed rows are invisible to other processes until a writer closes, multi-session
coordination cannot rely on them.

## Open hypotheses
1. WAL visibility across processes in this environment (checkpoint timing, shm handling).
2. Harness pollution: earlier runs deleted a root while panes held it, leaving orphaned
   `-wal`/`-shm` inodes (observed via /proc/*/fd "(deleted)").
3. A real multi-process Store defect (needs a two-process probe without panes).

## Next step (not run)
Two plain Node processes on a scratch root: A opens Store and composes launch:false; B opens
Store and reads org.teams — repeated with B started before/after the write. This isolates SQLite
WAL visibility from Pi/Herdr entirely.
