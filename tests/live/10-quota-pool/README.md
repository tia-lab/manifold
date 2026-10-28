# 10-quota-pool — per-owner quota and attempt ceiling (live)

## Method (live)
Two visible tabs, one prompt each:
- **10a** PM pane composes three delegate-led crews with `launch:true` → the third is refused by
  its per-owner quota; two teams and two launches remain.
- **10b** lead pane composes three crews with `launch:true` at a 3-seat ceiling → the third is
  refused by the attempt limit and creates no team.

## Success criteria (verify.ts)
1. The delegate owns exactly two teams.
2. The third compose is refused with `Per-owner team quota reached (2/2)`.
3. Two launches happened (one per crew).
4. The ceiling case refuses the third compose with `Active-attempt limit reached; 3 seat(s)…`.
5. No team is created by the refused compose.

## Note
A delegate-led crew uses its own team-lead role (like the shipped profile), not the human-facing
`lead` role — see ISSUES L5.
