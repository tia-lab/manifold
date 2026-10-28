# 06-archive-name — retired names are released

Archive is the only exit from retired and releases the team name.

## Method
Scripted agents on a real `Store` (real SQLite, permissions, liveness) on a fresh
`/tmp/manifold-live` root. Run with `node --experimental-strip-types tests/live/semantics.ts`;
each test writes `verified.json` here.

## Success criteria
- active holder → `pick another name`
- archive on non-retired → `Only a retired team can be archived`
- retired holder → `…retired team … archive it or pick another name`
- after archive → name reusable, state `archived`

## Evidence
`verified.json` (all criteria true), produced `2026-10-28`.

## Live delta
The server-side semantics are exercised end to end; the real-pane/wake path is covered by
`03-first-message-wake`. A pane-level kill variant is not re-run here (it needs a live session
that is deliberately ended); the release/recovery path is.
