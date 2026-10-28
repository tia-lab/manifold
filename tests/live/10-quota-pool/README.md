# 10-quota-pool — per-owner quota and attempt ceiling

## Live delta
The enforcement rules with a real Store: a delegate PM composes exactly its per-owner quota and
is refused beyond it; launching new agents stops at the seat ceiling with `LIMIT` and creates no
team. Unit suites cover the same rules in isolation.

## Method
`node --experimental-strip-types tests/live/semantics-elastic.ts` (two fresh /tmp roots, real
Store, fake launcher for the launch case). Writes `verified.json`.

## Success criteria
1. The PM's third compose is refused with `Per-owner team quota reached (2/2)`.
2. Exactly two teams are owned by the PM.
3. Three launches fill a 4-seat ceiling (`seatAgents = 4`).
4. The next launch is refused with `Active-attempt limit reached; 4 seat(s) already committed.`
5. The refused compose creates no team.
