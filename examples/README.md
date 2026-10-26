# Manifold examples

Concrete, ready-to-adapt configurations for common Manifold uses. Each folder is
self-contained: one `.pi/manifold/project.json` plus this README explaining what it
sets up and how it is organized at runtime.

| Folder                  | Use case                                      | Teams object | Topology   |
| ----------------------- | --------------------------------------------- | ------------ | ---------- |
| 01-communication-only   | Async peer messaging, no team management      | omitted      | none       |
| 02-engineering-workflow | Lead dispatches features/fixes to a hub squad | present      | hub        |
| 03-research-mesh        | Parallel research that converges on a lead    | present      | mesh       |
| 04-sequential-pipeline  | Strict design -> implement -> review pipeline | present      | sequential |

## project.json

One strict JSON object: the compact profile plus `projectId`. There is no separate
config.json or teams.json and no legacy fallback; a missing project.json refuses
activation even if older files remain on disk.

- Omit `teams` for communication only. Every organization op (team._,
  feature.dispatch, org._) is denied.
- Include `teams` to enable organization work: templates, taskKinds, caps,
  permissions, optional launchProfiles, optional deadlines.
- Reference/catalog form (active + profiles with use/clone entries) is also
  supported for operators who fetch or clone profiles; examples here use inline.

## Using an example

1. Copy its `project.json` into your project as `.pi/manifold/project.json`.
2. Export the NATS servers env var named in `connection.serversEnv`.
3. Launch-profile `cwd` values are relative to the project root (`.` means the
   root). Change them to the directory the agent should start in.
4. Start each agent as its own Pi session:
   `pi --manifold-agent <agent-id> --manifold-root <project-root>`

## Validation

Every example validates against `src/types/profile.ts` and expands through the
same Manifest/TeamsBlueprint validators. Launch-profile cwd values are placeholders
and are not checked until the profile is expanded against a real project root.

## Shared fixtures

examples/communication.project.json is the canonical communication-only base read
by tests/helpers.ts and scripts/experiment.ts. The teams example used by schema and
blueprint tests is examples/02-engineering-workflow/project.json. Do not rename
them without updating those readers.
