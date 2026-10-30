# Workspace roots — opt-in multi-root foundation

## Status

Implemented slice: project-config parsing, validation and path resolution only.
Claims, the database schema/migrations and launches are **not** changed by this
slice; they consume these roots in a later slice.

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

## Open questions for the next slice

- How a claim or launch names its target root (field on the request versus a
  per-agent binding) is not decided here.
- Database schema and migrations for a per-assignment root are not part of this
  slice; claims currently remain primary-root only.
