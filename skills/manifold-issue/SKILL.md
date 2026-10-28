---
name: manifold-issue
description: File a complete, evidence-backed issue about Manifold itself using the issue.template and issue.open ops. Use only when the project enables issue reporting and the problem is in Manifold, not your assigned project work.
---

# Manifold issue reporting

Use this skill when you hit a defect, friction, documentation gap, workflow break or
missing capability **in Manifold** while working. It is not for project work, peer
disagreements, owner decisions or model quality.

The template returned by `issue.template` is the contract. This page is conduct.
If they disagree, the template and schema win.

## Gate

1. `issue.template` returns `INACTIVE` → the feature is disabled; report it to the
   lead and stop.
2. Is the problem in Manifold — tool, op, TUI, skill, docs, protocol or workflow?
   If it is in your assigned project, do not file here.
3. Can you point to exact evidence? If not, gather it first.
4. One problem per issue. Split bundled findings.

## Definition of done

A maintainer can reproduce the problem and decide what to do **without asking a
follow-up question**.

## Workflow

1. `{"op":"issue.template","category":"bug"}` (or another category).
2. Read `required`, `fields` and `example`; note `templateVersion`.
3. Fill every required field with concrete observations. No placeholders.
4. `{"op":"issue.open", "requestId":"<stable>", "category":"…",
   "templateVersion":"…", ...}`
5. If the answer is `CONFLICT` with candidates: extend the same issue, or create
   new with `forceNew:true` and a concrete `newReason`.
6. Keep the returned issue id. Do not file the same report again.
7. Continue your assigned work; filing does not replace doing it.

Retry the **same requestId** only with identical input. A changed report needs a
new requestId. Never retry `DENIED`, `LIMIT` or a stale template.

## Categories

| Category | Use for | Required beyond the common fields |
| --- | --- | --- |
| `bug` | A real defect with a wrong result | steps, expected, actual, reproducibility |
| `ergonomics` | Tool/usage friction that costs turns or tokens | attempted, friction, wouldHaveHelped, frequency |
| `docs` | Documentation that misleads or is incomplete | location, currentText, whyMisleading, proposedText |
| `workflow` | A process that breaks or forces a workaround | currentFlow, breakingPoint, proposedChange, risk |
| `feature` | A missing capability | problem, proposal, alternatives, impact, acceptanceIdea |

Common required fields: title, summary, severity, affected, evidence.

## Evidence bar

- Exact op/command and the full input JSON (redacted).
- Exact output, error code and message.
- Expected versus actual.
- Smallest numbered reproduction.
- Frequency: always / sometimes / once.
- Affected area: op, file path, menu item or skill section.
- Impact: who is blocked, what work is lost.

Do not invent environment data. Manifold fills project id, digests, reporter,
role, time and template version itself.

## Writing rules

- Title: specific, searchable, ≤120 characters; no category prefix, no "it doesn't work".
- Summary: 2–4 sentences — what, where, impact.
- Severity: `blocker` = cannot complete authorized work, data loss or security;
  `major` = costly or recurring with a workaround; `minor` = cosmetic or single low impact.
- Never include tokens, keys, passwords, private peer message bodies or credentials.
  Redact paths when sensitive. Manifold rejects obvious secret patterns.
- For `feature`, state the problem before the proposal.
- For `docs`, quote the current text exactly.

## Deduplication

- The same fingerprint extends the existing issue; it never creates a duplicate.
- Near matches are `CONFLICT` with candidates. Extend when the evidence belongs to
  that issue; create new only when the problem is genuinely different, and say why.
- Extending appends an occurrence; it never overwrites the original report.
- Caps: 5 new issues and 20 occurrences per agent per 24 hours. Extend rather than
  repeat; a `LIMIT` means stop filing and report the cap.

## Anti-patterns

- "The tool is confusing" with no op, input or output.
- Five findings in one report.
- Filing project work, a peer disagreement or an owner decision as a Manifold issue.
- Re-filing the same problem every shift instead of extending it.
- Putting a secret in evidence "for completeness".
- Filing while blocked instead of reporting the blocker to the lead; file only the
  Manifold defect itself.

## Failures

| Result | Action |
| --- | --- |
| `INACTIVE` | Feature disabled; stop and report |
| `INVALID_REQUEST` | Fix the named field; retry the same requestId |
| `CONFLICT` | Read candidates; extend or forceNew with reason |
| `LIMIT` | Stop filing; report the cap |
| `STORAGE_UNAVAILABLE` | Preserve the report; report the path problem |
| stale `templateVersion` | Call `issue.template` again |
