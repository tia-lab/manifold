# 08-crash-release-recovery — release, relaunch, reassign

A released session is no longer live; its open work must be failed, then the relaunched agent can take new work.

## Method
Scripted agents on a real `Store` (real SQLite, permissions, liveness) on a fresh
`/tmp/manifold-live` root. Run with `node --experimental-strip-types tests/live/semantics.ts`;
each test writes `verified.json` here.

## Success criteria
- released worker leaves the live set
- its orphaned assignment is failed (recovery is fail/cancel)
- relaunched worker accepts the new assignment

## Evidence
`verified.json` (all criteria true), produced `2026-10-28`.

## Live delta
The server-side semantics are exercised end to end; the real-pane/wake path is covered by
`03-first-message-wake`. A pane-level kill variant is not re-run here (it needs a live session
that is deliberately ended); the release/recovery path is.
