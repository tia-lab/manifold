# Opt-in profile composition

Status: implemented and independently reviewed on 2026-10-27. The lead verified
36 targeted tests and static checks; the reviewer confirmed the repaired command
boundaries with 15 isolated probes. Live activation remains unexecuted. This is
the normative contract for the composition patch; default-off behavior is unchanged.

## Scope

Composition is available only in the **reference/catalog** form of
`.pi/manifold/project.json`. The inline form is unchanged: it has no catalog and
no selection fields. Composition is explicit; there is no implicit all-profiles
mode, no automatic namespace/ref rewriting and no second scheduler or database.

Each selected profile must already be a valid compact profile on its own.
Composition merges independently valid profiles; it does not repair missing
roles, templates or references.

## Public project.json selection

```json
{
  "format": 1,
  "projectId": "example-project",
  "active": "primary",
  "allow_multi_profile": true,
  "active_profiles": ["primary", "secondary"],
  "profiles": {
    "primary": { "mode": "clone" },
    "secondary": { "mode": "use", "source": { "kind": "url", "url": "https://example.test/profiles" }, "version": "v1" }
  }
}
```

- `allow_multi_profile`: boolean, default `false`. It is a strict
  reference/catalog field only.
- `active_profiles`: required when `allow_multi_profile` is `true`. It is a
  1..32 entry list of unique catalog names (the same `Id` grammar as profile
  names). Every name must exist in `profiles`. `active_profiles[0]` must equal
  `active`. The list order is significant and defines composition order.
- With `allow_multi_profile` absent or `false`, `active_profiles` must be
  absent. That preserves today's single-active behavior exactly.
- `active_profiles` with `allow_multi_profile: false` is `INVALID_REQUEST`,
  never ignored.
- Inline `project.json` rejects both fields as unknown fields.
- Selection failures (missing selection, empty list, duplicate name, unknown
  name, more than 32 names, or `active` not first) are `INVALID_REQUEST`.
  Definition conflicts are `CONFLICT`. Selected input corruption or a pending
  composition journal is `STORAGE_UNAVAILABLE`.

## Loading

`loadActiveConfiguration(root)` remains the public loader entry point. With
composition enabled it returns one `LoadedConfiguration`: one composed
`manifest`, one optional `teams`, `policyDigest`, `blueprintDigest`,
`sourceDigest`, the validated `pointer`, `active` equal to the primary, and
`allowMultiProfile`/`activeProfiles` mirroring the validated selection.

Every selected profile is loaded through the existing clone/use path rules:

- a `use` profile must agree with its pointer and lock source/version, have the
  correct commit nullability, and have a cache blob whose SHA-256 and byte count
  match the lock entry;
- a `clone` profile must exist, have no lock entry, and parse as a valid profile;
- every selected profile is parsed and expanded (including safe relative launch
  cwd checks) before composition.

The same selected-input validator is used by `loadActiveConfiguration` and by
`status`/`compositionTarget`. `status` therefore cannot report healthy effective
digests for a selection the loader rejects: a raw `__proto__` definition key, a
selected clone with a lock entry, or a selected use profile whose lock/cache size
does not match all surface as `compositionError` with no effective digests.

Under composition, unselected catalog entries are not loaded and are not
validated. A broken unselected entry does not affect the effective
configuration.

If any journal exists while composition is enabled, activation fails closed with
`STORAGE_UNAVAILABLE` and names `/manifold-profile recover`, even when the
journal says `affectsActive: false`. This is stricter than the default-off
single-active path, which keeps its existing journal behavior.

## Effective manifest

Start from the primary profile's normalized manifest. Compose:

| Field | Rule |
| --- | --- |
| `version`, `projectId` | Version 1; `projectId` comes from the pointer. |
| `humanFacingRole`, `connection` | Every selected profile must be deeply identical to the primary. Unequal values are `CONFLICT`; the primary's value is used. |
| `maxActiveAttempts` | Primary only. Never summed. Non-primary values are ignored as the documented primary-global rule. |
| `roles` | Union by role id. After per-profile normalization, identical definitions deduplicate; unequal definitions are `CONFLICT`. Routes are not merged or rewritten. |
| `teamIds` | Union of ids; duplicate ids deduplicate. |
| `agents` | Union by agent id. Identical `{id, role, team, parentId}` definitions deduplicate; unequal definitions are `CONFLICT`. |

After agent deduplication, at most one distinct agent may have `role` equal to
`humanFacingRole`. Two or more distinct human-facing agents are `CONFLICT`; an
identical shared agent deduplicates and counts once. Zero is allowed, and the
default-off single-profile policy is unchanged. The same role string alone does
not establish one human-facing identity: `OrgCore.isOwner` grants authority by
role, so composition must enforce the distinct-agent count.

Run the normal `validatePolicy` on the final manifest, including reserved
`control` identity, duplicate ids, role/team resolution and reporting cycles.

## Effective blueprint

All selected profiles must agree on whether they define `teams`. A mixed
selection is `CONFLICT`. If none define `teams`, the effective `teams` is
`undefined` (communication-only policy).

Otherwise compose:

| Field | Rule |
| --- | --- |
| `templates`, `taskKinds`, `permissions`, `launchProfiles` | Union by id. After per-profile normalization, deep-identical definitions deduplicate; unequal definitions are `CONFLICT`. |
| `caps`, `deadlines` | Primary only. Non-primary values are ignored; never summed. |

Permissions require exact object equality. There is no field merge, no
`mayCreateTeam` array union and no last-wins behavior.

Run the normal final checks: `validateTeamsBlueprint`,
`validateTeamsBlueprintPolicy(finalTeams, finalManifest)` and
`validateLaunchProfiles(root, finalTeams)`. Existing safe path, cwd, template
inheritance, bounds, topology, task-kind and permission validation remains in
force.

Record ids that collide with `Object.prototype` names are handled explicitly.
`constructor` and `toString` remain ordinary own keys: composition must not read
an inherited member as an existing definition, must not mutate a prototype, and
must retain and validate those ids as own entries in the final manifest and
blueprint. `__proto__` is reserved in composition: a selected profile that owns
`__proto__` in roles, templates, task kinds, permissions or launch profiles is
refused with `INVALID_REQUEST` before composition/effects. This prevents Zod
normalization from silently dropping the id or a restored value from bypassing
checks. Default-off parsing keeps its existing behavior.

## Fingerprints

With composition disabled, `sourceDigest` is unchanged: the lock entry's
`resolved.sha256` for a `use` profile, or the SHA-256 of the clone bytes.

With composition enabled, including a one-name selection:

```text
sourceDigest = digest(active_profiles.map(name => [name, inputSha(name)]))
```

`digest` is the canonical SHA-256 helper in `src/policy.ts`; `inputSha(name)` is
the same per-profile lock/cache or clone SHA-256. The array-pair order and every
selected name/content therefore contribute. `policyDigest` and
`blueprintDigest` are digests of the effective composed values, so a
non-primary change that is intentionally ignored by the primary-global budget
rule changes `sourceDigest` but may leave both effective digests unchanged.

## Command behavior

Catalog commands keep their existing default-off behavior. When
`allow_multi_profile` is `true`:

| Command | Behavior |
| --- | --- |
| `status [NAME]` | Supported. Reports the composition switch, selection, per-profile status and effective digests. Uses the same selected-input validation as loading; invalid input yields `compositionError` and no effective digests. Must not silently omit a selected profile. |
| `recover`, `gc` | Supported unchanged; recovery remains available. |
| `add NAME SOURCE VERSION` | For an unselected name, existing add/repair behavior is unchanged. For a selected name, add is an idempotent no-op only when the existing lock/cache SHA-256 and byte count are healthy; otherwise it is refused with `CONFLICT`/`STORAGE_UNAVAILABLE` before fetch or writes. |
| `update NAME [VERSION]` | Allowed only when `NAME` is not selected. A selected name is rejected with `CONFLICT` before fetch, cache write, journal or rebind. |
| `clone NAME` | Allowed only when `NAME` is not selected. A selected name is rejected with `CONFLICT` before effects. |
| `remove NAME` | Allowed only when `NAME` is not selected. A selected name is rejected with `CONFLICT` before effects. |
| `use NAME`, `switch NAME` | Rejected with `CONFLICT` while composition is enabled. Change the primary/selection by editing `project.json` and rebinding at a safe boundary. |

Unsupported mutations must fail before effects. A selected profile is not
silently updated, cloned or removed while it is part of the effective
composition; use `project.json` to change the selection. `add` never refetches
or repins selected content: disable composition at the existing safe boundary,
repair the profile with `update`, then re-enable composition. Recovery and the
shared operator lock semantics are unchanged.

## Acceptance ledger

Each item is a required check for the composition patch. Executed evidence and
independent review are recorded below; owner acceptance is not claimed.

| ID | Check |
| --- | --- |
| A1 | `allow_multi_profile` absent/false preserves the existing single-active load; `sourceDigest` equals the selected input SHA and no secondary input is composed. |
| A2 | `allow_multi_profile: true` requires a nonempty, unique, in-catalog selection with `active_profiles[0] === active`; missing/empty/duplicate/unknown/not-first cases fail `INVALID_REQUEST`. |
| A3 | `active_profiles` with `allow_multi_profile` false is refused, not ignored. Inline configuration rejects both fields. |
| A4 | An unselected broken catalog entry is not loaded or validated under composition. |
| B1 | Two different-team profiles compose roles, `teamIds`, agents, templates, task kinds, permissions and launch profiles into one effective configuration. |
| B2 | The loader returns one manifest/blueprint and the normal shared SQLite/rebind path is used, not a second scheduler or database. |
| C1 | Unequal duplicate role, agent, template, task-kind, launch-profile or permission definitions fail `CONFLICT`; unequal `humanFacingRole` or `connection` fails `CONFLICT`. |
| C2 | Identical duplicate definitions deduplicate; there is no last-wins, route merge or permission-array union. |
| C3 | `validatePolicy`, `validateTeamsBlueprint`, `validateTeamsBlueprintPolicy` and `validateLaunchProfiles` run on the final composed result. |
| C4 | After identical-agent deduplication, at most one distinct agent has the `humanFacingRole`; two distinct agents fail `CONFLICT`, zero is allowed, and default-off single-profile behavior is unchanged. |
| C5 | `constructor` and `toString` in roles, templates, task kinds, permissions and launch profiles remain own validated definitions, never inherited members or prototype mutations. A selected profile owning `__proto__` in those records is refused with `INVALID_REQUEST`; default-off parsing is unchanged. |
| D1 | The primary's `maxActiveAttempts`, `caps` and `deadlines` are used once; secondary values are never summed. Changing only a secondary's ignored budget leaves the effective policy digest unchanged. |
| D2 | No automatic id namespacing, reference rewriting or new policy language is introduced. |
| E1 | `sourceDigest` deterministically covers every selected name and input SHA in selection order. |
| E2 | A selected non-primary use/clone with a missing, mismatched or corrupt lock/cache/clone fails `STORAGE_UNAVAILABLE`; any composition journal fails closed with recover guidance. |
| E3 | Default-off single-active journal behavior and existing live-attempt, rebind and uncertain-effect protections are unchanged. |
| F1 | `status` exposes the composition switch, selection and effective digests; `recover`, `gc` and `add` remain usable. |
| F2 | `update`, `clone` and `remove` on a selected name fail `CONFLICT` before fetch or effects. |
| F3 | `use` and `switch` fail `CONFLICT` while composition is enabled. |
| F4 | Non-selected updates/clones/removals do not change the effective composition; unsupported mutations fail before effects, and a live binding refuses selected mutations. Recovery remains available. |
| F5 | Selected `add` is an idempotent no-op only when the existing lock/cache SHA-256 and byte count are healthy. Missing, corrupt or mismatched selected lock/cache metadata is refused with `CONFLICT`/`STORAGE_UNAVAILABLE` before fetch, cache write, journal or pointer/lock change. Default-off and unselected repair still refetch and write. |
| F6 | `status`/`compositionTarget` apply the same selected-input `__proto__`, clone-lock and use lock/cache-size validation as runtime loading; invalid input produces `compositionError` and no healthy `policyDigest`/`blueprintDigest`, with no writes. |
| G1 | `tests/profile-composition.test.ts` exercises default-off, successful composition, selection/conflict failures, primary budgets, source digests, selected corruption and journal refusal. |
| G2 | `tests/profile-composition-commands.test.ts` exercises the command guards before effects. |
| G3 | `npm run check` passes and `npm test` counts are reported; no live configuration switch, broker/service change or Git mutation is performed. |

Executed evidence (2026-10-27, eng-1): `tests/profile-composition.test.ts` and
`tests/profile-composition-commands.test.ts` pass 36/36, including the distinct
human-facing-agent, identical-dedupe, zero-owner, default-off, `constructor`/
`toString` own-key, reserved `__proto__` refusal, selected-add repair refusal
and status selected-input parity checks. `npm run check` passes. `npm test`
reports 315 tests, 314 pass, 0 fail, 1 skipped (the opt-in live NATS test). The
copyable USAGE composition example loads through
`loadActiveConfiguration` in a temporary root with both teams, three agents and
the primary's `maxActiveAttempts: 8`. No live configuration, broker, service or
Git mutation was performed.

Final verification (2026-10-27): the lead independently ran the two composition
suites (36/36) and `npm run check` successfully. Reviewer `rev-1` reported PASS
with 15/15 isolated public-command/loader probes for selected-add refusal before
fetch/writes, unchanged allowed repair paths, and status/load validation parity
(assignment `1bd7db5d-0d0c-46a3-8f91-6484443cd6d4`, report cursor 613).
The reviewer used temporary roots and stub fetch; live DB/rebind, broker and
project activation remain unexecuted. No unchanged broad suite was rerun for
this final confirmation; the full-suite count above is the engineer's evidence.

## Copyable example and limits

See [USAGE.md](../USAGE.md#composing-selected-profiles) for a complete two-clone
example. In that example both profiles declare the same `lead`, `engineer` and
`researcher` roles and the same connection; they differ in `teamIds`, agents
and their primary-global `maxActiveAttempts`.

Precise limits:

- reference/catalog only; inline configuration is not composable;
- explicit selection only; no implicit all-profiles mode;
- shared duplicate ids must be identical after normalization, so compose
  different teams with distinct ids or intentionally shared definitions, not
  divergent versions of the same id;
- one `humanFacingRole` and one `connection` across the selection;
- one primary-global budget set and one effective blueprint/checkpoint;
- the selection is changed by editing `project.json`, not by catalog commands;
- no automatic rebind, namespacing, external research, UI or autonomous
  scheduler is added by this feature;
- `__proto__` is reserved for composed definitions; `constructor`/`toString`
  remain safe own ids.
