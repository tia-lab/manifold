# Workspace roots — opt-in multi-root workspace

## Status

Implemented: project-config parsing, validation and path resolution (slice 1),
plus root-scoped path claims, the additive `claims.root_name` column and
root-scoped launch profiles (slice 2). Secondary roots remain claim/launch
targets only: config, state and the database stay on the primary root.

## Scope

Manifold binds every policy, state and database path to one canonical project
root through `safePath(root, path)` in `src/policy.ts`. A team that works
across several repositories on disk therefore needs an explicit, bounded way to
name other directories.

This specification adds an **opt-in, default-off** workspace declaration:

- Default off. When `workspace` is absent from `.pi/manifold/config.json`,
  behavior is byte-for-byte identical to the single-root contract: the resolver
  returns the primary root alone, and no existing `safePath` call changes.
- Configuration is the only authority. A root exists because the project config
  declares it; message content, agent claims, skills and conversation summaries
  cannot add, rename or widen a root.
- **Secondary roots are claim/launch TARGETS ONLY; the primary root remains the
  sole authority and the only location of config, state and the DB.**

## Config shape

A top-level `workspace` block in `.pi/manifold/config.json`, valid in both the
inline project file and the profile pointer:

```json
{
  "format": 1,
  "projectId": "example",
  "limits": { "maxActiveAttempts": 8, "reservedAttempts": 1 },
  "workspace": {
    "roots": [
      { "name": "api", "path": "/srv/git/api" },
      { "name": "docs", "path": "packages/docs" }
    ]
  },
  "active": "eng",
  "profiles": { "eng": { "mode": "clone" } }
}
```

- `workspace.roots` is a list of 1..16 entries; each entry is exactly
  `{ "name": <Id>, "path": <string> }` and unknown keys are rejected.
- `name` uses the existing `Id` pattern (`^[A-Za-z0-9_-]{1,64}$`).
- `path` is a directory, either absolute or relative to the primary project
  root, 1..4096 characters with no control characters.
- `primary` is a reserved root name for the primary project root and cannot be
  declared as a secondary root.

## Invariants

Validation fails closed with `INVALID_REQUEST` for every declared root:

1. The directory must exist and be a directory, and its real path is resolved
   once with `realpath`. A symlinked path is accepted as a root and stored in its
   resolved form; symlinks are not followed piecemeal.
2. A root must not contain, and must not be contained by, the primary
   `.pi/manifold/` directory in either direction. The state directory therefore
   can never become a workspace root, and the project root cannot be redeclared
   as a secondary root.
3. Traversal segments (`..`) are rejected in the declared path. A repository
   outside the primary tree is declared with an absolute path, not by walking
   up out of the project. `safeWorkspacePath` additionally rejects traversal,
   absolute escapes and symlink components inside a root, using the same
   containment check as `safePath`.
4. Duplicate `name` values are rejected, including a declaration that reuses the
   reserved primary name.
5. An unknown root name passed to `safeWorkspacePath` is `INVALID_REQUEST`; an
   escape attempt is `DENIED`, matching `safePath`.

The loader validates declared roots eagerly at load time, so an invalid
declaration refuses the whole project read rather than surfacing later at a
claim or launch.

## API

In `src/policy.ts`, additive to the existing `safePath` (which is unchanged, as
are all of its call sites):

- `resolveWorkspaceRoots({ root, workspace? })` -> `{ primary, roots }`, where
  `roots` is a `ReadonlyMap` of realpath'd directories that always contains the
  primary under `primary`.
- `safeWorkspacePath(roots, rootName, relPath)` -> absolute path inside the named
  root, applying `safePath`'s containment check against that root.

Zod schemas and types: `WorkspaceSchema`, `WorkspaceRootSchema`, `Workspace`,
`WorkspaceRoot` in `src/types/policy.ts`.

## Acceptance

`tests/workspace-roots.test.ts` covers: the absent block yielding only the
primary root; a valid relative root and a valid absolute root resolving with
contained paths; traversal, absolute-escape, symlink-escape and unknown-root
refusals; non-existent roots, roots overlapping `.pi/manifold/`, duplicate
names, the reserved name and the Zod shape; and loader-level refusal for an
invalid declaration in both inline and profile-pointer configs.

## Claims (slice 2)

A claim names its target root explicitly; omitting it means the primary root, so
existing requests and all existing rows behave exactly as before.

```json
{ "op": "assign", "requestId": "a1", "task": "...", "team": "...",
  "claims": [ { "kind": "path", "scope": "src/queue.ts", "root": "praxis" } ] }
```

- `ClaimInputSchema`/`ClaimSchema` and the assign/dispatch claim request accept
  an optional `root: Id`. An undeclared name is `INVALID_REQUEST`.
- `OrgCore` resolves the declared roots once at construction
  (`resolveWorkspaceRoots({ root, workspace })`) and resolves every path claim
  through `safeWorkspacePath(roots, rootName, scope)`, so all existing
  normalization, traversal, absolute-path and symlink refusals still apply —
  now inside the named root.
- Conflict rules: `shared-resource` claims stay project-global and
  root-agnostic; `path` claims conflict only when the roots match, and then
  with the unchanged prefix-containment test. `praxis:src/foo` and
  `primary:src/foo` never collide; `primary:src` still blocks
  `primary:src/foo`.
- Persistence: `claims.root_name TEXT NOT NULL DEFAULT 'primary'` with an index
  on `(root_name, scope) WHERE released_at IS NULL`. The migration is additive
  via `ensureColumn`, so pre-existing rows read back as `primary` and conflict
  exactly as before. No schema-version bump: the column is ensured on every open
  before the claim indexes are created, and the existing version-gated migration
  chain is untouched.
- The claim root is never updated, so the existing immutability trigger keeps its
  column list; a claim's root is fixed at insert.

## Launch profiles (slice 2)

A launched profile may target a named root; omitting it keeps today's behavior.

```json
{ "launchProfiles": { "scoped": { "kind": "pi", "executable": "pi",
    "model": "model/id", "cwd": ".", "root": "praxis" } } }
```

- `LaunchProfileSchema` and the portable compact profile accept an optional
  `root: Id`. An undeclared name is `INVALID_REQUEST`.
- `launchProfiles.<id>.cwd` is interpreted relative to that named root. Because
  compact-profile cwd expansion still happens against the primary root (see the
  limitation below), a root-scoped profile must use `cwd: "."`, and that
  requirement is enforced by the portable schema rather than silently ignored.
- Validation: `validateLaunchProfiles` rejects a cwd that is neither the
  expansion placeholder (the primary root) nor contained by the named root, using
  `safeWorkspacePath` semantics, so traversal, absolute escapes and symlink
  components are refused per root. The realpath and directory checks are
  unchanged.
- Launch: `LaunchService` re-bases the profile cwd onto the named root before
  pane provisioning and before `launcher.launch`, so the pane cwd and the
  `agent start` cwd are the secondary root, never the primary root.

## Known limitation

Compact-profile `cwd` is still expanded against the primary root by
`src/loader/expand.ts` before the named root is applied. A root-scoped profile
therefore expresses its cwd as `"."` (the named root itself); subpaths such as
`"src/app"` are refused rather than silently resolved into a phantom
primary-side directory. Supporting subpaths needs root-aware cwd expansion in
the loader (one function: `expandCwd`/`expandLaunchProfiles`), which is outside
this dispatch's write scope.

## Open questions for the next slice

- Whether a claim root should be visible in the assignment read model
  (`ClaimSchema.root` is currently optional and omitted by the legacy reader).
- Root-aware launch cwd subpaths, which depend on the loader change above.
- Whether a workspace block change should count as a policy generation change;
  today only policy, blueprint and limits digests gate a rebind.
