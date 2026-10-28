# Issue reporting (agent feedback loop)

Status: **implemented (v1)**. Owner-ordered minimal feature. No git, push, clone,
status or close/reopen machinery.

## Purpose

Let a running agent file a structured, evidence-backed issue about **Manifold
itself** — tool, ops, TUI, skills, docs, protocol, workflow — without leaving its
assignment and without a lossy relay through the lead.

## Non-goals (v1)

- No close, reopen, triage state, resolution or lifecycle.
- No GitHub API, tokens or OAuth.
- No clone/pull/push/commit. Manifold never runs git.
- No derived index or background sync.
- No issue about project work, peer behaviour or owner decisions.

## Configuration

Optional top-level block in `.pi/manifold/project.json`:

```json
"issue": {
  "active": true,
  "path": "/abs/path/to/issues",
  "categories": ["bug", "ergonomics", "docs", "workflow", "feature"]
}
```

- Absent or `active:false` → feature off: no ops, no reads, no writes.
- `path` must be an **existing absolute directory**, writable by the process.
  A git URL is rejected with: "clone the repository with SSH and point path at the
  working tree." Manifold performs no git operations in v1.
- `categories` optional; may only narrow the fixed five. Unknown name → load error.
- Config is validated at load; an `active` block without a valid path fails closed.
- The issue block is part of the loaded manifest and therefore the **policy
  digest**: enabling or changing it follows the existing rebind boundary.

## Operations

| Op | Request | Result |
| --- | --- | --- |
| `issue.template` | `{category}` | `{category, templateVersion, skill: "manifold-issue", required, fields, example}` |
| `issue.open` | `{requestId, category, templateVersion, title, summary, severity, affected, evidence, ...categoryFields, extend?, forceNew?, newReason?}` | `{created: "ISS-…"}` or `{extended: "ISS-…", reportCount}`; a near match is `CONFLICT` with candidates and no write |

- Both require an active bound identity and `issue.active`.
- `issue.template` performs no write.
- `requestId` is stable: a retry with identical input returns the original
  receipt (matched from the stored occurrence) and never appends twice.
- Server fills: `projectId`, policy/blueprint digests, reporter (binding agent),
  role, `reportedAt`, `templateVersion`. The agent cannot override them.
- Unknown fields are rejected.

## Categories and required fields

Fixed set: `bug`, `ergonomics`, `docs`, `workflow`, `feature`.

Common: `title` (≤120), `summary` (≤2000), `severity`
(`blocker|major|minor`), `affected` (op/path/menu/skill reference), `evidence`
(text, ≤32 KiB).

| Category | Additional required |
| --- | --- |
| bug | `steps`, `expected`, `actual`, `reproducibility` (`always|sometimes|once`) |
| ergonomics | `attempted`, `friction`, `wouldHaveHelped`, `frequency` |
| docs | `location`, `currentText`, `whyMisleading`, `proposedText` |
| workflow | `currentFlow`, `breakingPoint`, `proposedChange`, `risk` |
| feature | `problem`, `proposal`, `alternatives`, `impact`, `acceptanceIdea` |

All required strings reject empty, `TBD`, `N/A`, `TODO`, `<...>` and bare `...`.

## Deduplication (no lifecycle)

Fingerprint = hash(`projectId`, `category`, normalized title, primary affected
key, optional error code).

- Exact fingerprint in an existing `ISS-*.json` → append an **occurrence**; update
  `lastSeenAt`, `reportCount`; `severity` = max; return `{extended}`.
- Near match (same category and title-token overlap or overlapping affected key) →
  `CONFLICT` with up to 3 candidates and no write; the agent retries with
  `extend: "ISS-…"` or `forceNew: true` plus `newReason`.
- No match → create.
- Occurrences are append-only: `requestId`, reporter, agent, role, at,
  `templateVersion`, evidence. The original report is never overwritten.
- Same `requestId` with different input is `CONFLICT`; it never overwrites.
- Normalized title: lowercase, punctuation collapsed to single spaces. Near match:
  same category and (Jaccard token overlap ≥ 0.5 or a shared primary affected key).
- `severity` becomes the maximum of all occurrences; never downgraded.

## Files

Written directly under `path` (no project subdirectory in v1):

```
ISS-<base36-time>-<6hex>.json   # source of truth, sortable id, schemaVersion 1
ISS-<base36-time>-<6hex>.md     # rendered for humans / git review (best effort)
.issue.lock                     # transient writers' lock (O_EXCL, stale reclaim)
```

Atomic write: temp file in the same directory, then rename. Existing files are
never truncated in place. If only the Markdown render fails, the JSON remains the
accepted source of truth and the next extend regenerates the Markdown. `issue.open` holds `.issue.lock` across scan + write
(short timeout; a lock older than 30 s may be reclaimed). Concurrent reports
therefore create one issue and append occurrences instead of racing two files.

## Caps and safety

- New issues: 5 per agent per rolling 24 h (created issues whose first occurrence
  is that agent). Extensions: 20 per agent per 24 h (occurrences added by that
  agent). `LIMIT` when exceeded; no silent drop.
- Reject obvious secrets (private-key blocks, `Bearer `, `token=`, `password=`).
- Redact nothing automatically; reject and tell the agent to redact.
- `path` symlinks resolved; must remain a directory.

## Skill

`skills/manifold-issue/SKILL.md`, declared in `package.json` `pi.skills`.
`issue.template` returns the same content inline because an agent may not be able
to read package files. The skill is conduct; the template and Zod validation are
the enforcement.

## Human entry

A "Report an issue" action in the `/manifold` screen: category picker → editor
prefilled with the template → `issue.open`. Humans review files in the configured
directory/repo; no new slash command.

## Failure behaviour

| Condition | Result |
| --- | --- |
| feature inactive | `INACTIVE` |
| path missing/unwritable at load | activation fails closed (`STORAGE_UNAVAILABLE`) |
| write fails | `STORAGE_UNAVAILABLE`; no partial `.json` |
| template version mismatch | `INVALID_REQUEST` → call `issue.template` again |
| placeholder/missing field | `INVALID_REQUEST` naming the field |
| near match without choice | `CONFLICT` with candidates (no write) |
| duplicate `requestId` | original receipt; no second write |

## Acceptance

- `tests/issue-reporting.test.ts`: disabled; template; create; exact extend;
  near-match candidates; extend/new choice; retry idempotency; files present and
  valid; append-only occurrence; caps; placeholder and secret rejection;
  unwritable path; version mismatch; git URL rejected; no git subprocess.
- Docs coverage: `issue.template` and `issue.open` in USAGE and the skill.
- No existing op or config behaviour changes; issue block is optional.

## Implementation

- `src/types/issue.ts` — config, categories, field specs, template version, fingerprint.
- `src/issues.ts` — validation, dedupe/extend, caps, lock, atomic JSON + Markdown.
- `src/types/policy.ts`, `src/types/profile.ts`, `src/loader/expand.ts`,
  `src/loader/compose.ts`, `src/loader/load.ts` — manifest/digest integration,
  profile composition and fail-closed path validation.
- `src/types/protocol.ts`, `src/extension.ts` — `issue.template` / `issue.open`
  and the `/manifold` "Report an issue" action.
- `skills/manifold-issue/SKILL.md` — conduct; declared in `package.json`.
- `tests/issue-reporting.test.ts` — 12 tests.

## Review record

- 2026-10-28 `contour_review` (staged, 2000 tokens): 0 source findings, 0 policy
  violations; coverage incomplete and explicitly not an approval (Markdown only).
- Semantic gate against the checklist: found and fixed (1) near-match result vs
  `CONFLICT` contradiction, (2) missing requestId idempotency, (3) no writer lock,
  (4) policy-digest boundary unstated, (5) missing schemaVersion/fingerprint
  normalization/threshold, (6) severity downgrade rule, (7) Markdown failure rule,
  (8) cap-count basis. Verdict: **approved for implementation**.

## Fast review gate

Approve only if: minimal (no git/lifecycle), authority-safe (agents cannot close,
push or edit config), completeness enforced by schema not skill alone, dedupe
semantics exact-vs-fuzzy are explicit, failure paths have tests, and nothing
writes outside `path`.
