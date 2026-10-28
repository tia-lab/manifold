# 04-assignment-liveness — dead, unreconciled and pending assignees

An assignment must not be parked on an agent with no live or pending session.

## Method
Scripted agents on a real `Store` (real SQLite, permissions, liveness) on a fresh
`/tmp/manifold-live` root. Run with `node --experimental-strip-types tests/live/semantics.ts`;
each test writes `verified.json` here.

## Success criteria
- dead (bound then released) → `CONFLICT: … no live or pending session`
- unreconciled (never-bound launch older than 2 min) → `CONFLICT: … unreconciled launch`
- pending (fresh launch) → accepted

## Evidence
`verified.json` (all criteria true), produced `2026-10-28`.

## Live delta
The server-side semantics are exercised end to end; the real-pane/wake path is covered by
`03-first-message-wake`. A pane-level kill variant is not re-run here (it needs a live session
that is deliberately ended); the release/recovery path is.
