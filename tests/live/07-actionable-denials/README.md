# 07-actionable-denials — refusals name the field

A denied actor must be told the governing field and the current value.

## Method
Scripted agents on a real `Store` (real SQLite, permissions, liveness) on a fresh
`/tmp/manifold-live` root. Run with `node --experimental-strip-types tests/live/semantics.ts`;
each test writes `verified.json` here.

## Success criteria
- worker compose → names `teams.permissions.worker.compose.templates`
- worker assign → names `mayAssign is false`
- worker retire → names `retireOwn = 'none'`

## Evidence
`verified.json` (all criteria true), produced `2026-10-28`.

## Live delta
The server-side semantics are exercised end to end; the real-pane/wake path is covered by
`03-first-message-wake`. A pane-level kill variant is not re-run here (it needs a live session
that is deliberately ended); the release/recovery path is.
