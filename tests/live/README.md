# Live tests — runner rules

These rules exist because two runs were lost to harness mistakes, not product bugs.

## 1. Never rebuild a root under live panes
Close the test's tabs first, then wait until **zero** processes hold the root's DB:

```bash
bash /tmp/fds.sh | wc -l   # must print 0 before rm/prepare
```

A pane that keeps a deleted `-wal`/`-shm` inode keeps accepting writes that nobody can read.

## 2. Never open the test DB externally while panes run
Every external open/close of a WAL database can reset the WAL; panes then keep writing into a
**deleted** `-wal`/`-shm` inode (observed via `/proc/*/fd`), so their commits are invisible to
everyone else and are lost on close.

- During a run: capture **in-pane** evidence (the agent's `org.teams`/`whoami`/inbox output,
  pane text, session JSONL) and runner timestamps (send/resume).
- After the test's panes are closed and handles reach 0: read the DB for durable rows
  (a normal SELECT-only connection; `{ readOnly: true }` also missed live frames).

## 3. Cross-process check inside the system
After a mutation, ask a **second pane/process** (the launched worker) to read the same fact
(`org.teams`, `whoami`) and capture its output. That is the product-path proof; the external DB
read is corroborating evidence, not the only evidence.

## 4. Stop rules
A failed criterion aborts the run with evidence; no silent retry, no second prompt for the same
step, and no root rebuild while panes are alive.

## 5. Reviewer loop
Every fix (harness or product) goes to the reviewer until APPROVE, then the test is re-run.
Big changes get a written plan first.
