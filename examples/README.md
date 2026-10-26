# Manifold examples

Concrete, ready-to-adapt configurations for common Manifold uses. Each folder is
self-contained: the JSON files Manifold reads plus this README explaining what it
sets up and how it is organized at runtime.

| Folder                  | Use case                                      | teams selector | Topology   | Files                    |
| ----------------------- | --------------------------------------------- | -------------- | ---------- | ------------------------ |
| 01-communication-only   | Async peer messaging, no team management      | false          | none       | config.json              |
| 02-engineering-workflow | Lead dispatches features/fixes to a hub squad | true           | hub        | config.json + teams.json |
| 03-research-mesh        | Parallel research that converges on a lead    | true           | mesh       | config.json + teams.json |
| 04-sequential-pipeline  | Strict design -> implement -> review pipeline | true           | sequential | config.json + teams.json |

## The two files

- config.json (previously manifest.json) - identity, roles, routing, the declared
  team catalog (teamIds), and the teams selector.
- teams.json (previously blueprint.json) - team templates, task kinds, caps,
  permissions, launch profiles, deadlines. Only read when teams is true or a path.

## The teams selector

- false (default) - communication only. Every organization op (team._,
  feature.dispatch, org._) is denied with "No owner blueprint is active".
- true - enable team management; load teams.json beside config.json.
- "path/to/teams.json" - enable team management from that in-root path.

## Using an example

1. Copy the example files into your project under .pi/manifold/:
   - config.json -> .pi/manifold/config.json
   - teams.json -> .pi/manifold/teams.json (only when teams is enabled)
2. Export the NATS servers env var named in connection.serversEnv.
3. Replace every launch-profile cwd with a real absolute path inside your
   project root.
4. Start each agent as its own Pi session:
   pi --manifold-agent <agent-id> --manifold-root <project-root>

## Validation

Every config.json and teams.json here validates against src/types/policy.ts and
src/types/org.ts. Launch-profile cwd values are intentional placeholders and are
not checked; set them to a real in-root directory before launching.

## Shared fixture files

examples/communication.config.json and examples/communication.teams.json are the
canonical "owner + delivery workers" fixture. tests/helpers.ts,
tests/teams-selector.test.ts, tests/teams-blueprint.test.ts and
scripts/experiment.ts read them directly. Do not delete or rename them without
updating those four references.
