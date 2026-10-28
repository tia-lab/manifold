# Live tests — runner rules

These rules exist because two runs were lost to harness mistakes, not product bugs.

- `11-full-power` — standalone 20-minute full-power test: run
  `bash tests/live/11-full-power/run.sh`. See its README for topology and result.

## 0. Roots live on a local filesystem
On the `/media` mount the panes' `-wal`/`-shm` inodes were **unlinked underneath them** (`/proc/*/fd`
showed `(deleted)`), so their commits were invisible to other processes and lost on close. The
same panes on `/tmp` kept live WAL handles. Live roots are therefore created under
`/tmp/manifold-live/<name>` by `prepareLocalRoot` and exposed as a symlink
`tests/live/<test>/root`. Never point panes at a root on `/media`.

## 1. Never rebuild a root under live panes
Close the test's tabs first, then wait until **zero** processes hold the root's DB:

```bash
bash tests/live/fds.sh <path-fragment> | wc -l   # must print 0 before rm/prepare
```

A pane that keeps a deleted `-wal`/`-shm` inode keeps accepting writes that nobody can read.

## 2. Never open the test DB externally while panes run
Every external open/close of a WAL database can reset the WAL; panes then keep writing into a
**deleted** `-wal`/`-shm` inode (observed via `/proc/*/fd`), so their commits are invisible to
everyone else and are lost on close.

- During a run: capture **in-pane** evidence (the agent's `org.teams`/`whoami`/inbox output,
  pane text, session JSONL) and runner timestamps (send/resume).
- After the test's panes are closed and handles reach 0: read the DB for durable rows with a
  normal connection plus `PRAGMA query_only=ON` (`{ readOnly: true }` also missed live frames).
- `/tmp/manifold-live` is volatile: a reboot loses the roots; run the test's `prepare.ts` again
  (it refuses a reused root and recreates the symlink).

## 3. Cross-process check inside the system
After a mutation, ask a **second pane/process** (the launched worker) to read the same fact
(`org.teams`, `whoami`) and capture its output. That is the product-path proof; the external DB
read is corroborating evidence, not the only evidence.

## 3b. Wait for the pane to be interactive before prompting
`herdr agent get <pane>` must report `interactive_ready: true` before the first
`herdr agent prompt`; otherwise the prompt is queued behind package loading and the
test appears to do nothing. Poll `interactive_ready` (bounded) instead of sleeping a fixed time.

## 4. Stop rules
A failed criterion aborts the run with evidence; no silent retry, no second prompt for the same
step, and no root rebuild while panes are alive.

## 5. Reviewer loop
Every fix (harness or product) goes to the reviewer until APPROVE, then the test is re-run.
Big changes get a written plan first.
