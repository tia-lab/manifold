# 05-whoami — self-describe matches reality

One call must answer who I am, what I may do, what is mine and what is left.

## Method
Scripted agents on a real `Store` (real SQLite, permissions, liveness) on a fresh
`/tmp/manifold-live` root. Run with `node --experimental-strip-types tests/live/semantics.ts`;
each test writes `verified.json` here.

## Success criteria
- lead: `humanFacing=true`, `capacity.owned=null`, `seats.reserved=1`
- worker: no compose grant, only its own assignments visible

## Evidence
`verified.json` (all criteria true), produced `2026-10-28`.

## Live delta
The server-side semantics are exercised end to end; the real-pane/wake path is covered by
`03-first-message-wake`. A pane-level kill variant is not re-run here (it needs a live session
that is deliberately ended); the release/recovery path is.
