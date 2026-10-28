# 11-topology — hub converger authority

## Live delta
The finalize authority rule with a real Store and a hub team: only a current member holding the
converger role may finalize. The unit suite covers the same guard in isolation.

## Method
`node --experimental-strip-types tests/live/semantics-elastic.ts` (fresh /tmp root, real Store,
`hub` template with `convergerRole: lead`). Writes `verified.json`.

## Success criteria
1. The converger assigner finalizes its own hub assignment (`state=finalized`).
2. A non-converger member assigning its own task cannot finalize it:
   `DENIED: Hub aggregation is exclusive to the hub role.`
