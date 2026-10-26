# Research mesh (parallel + convergence)

Independent researchers work on a question in parallel; mesh rounds let each
member report, then the lead (converger) closes the round and decides. Good for
multi-source analysis, literature surveys, or competing hypotheses.

## Files

- config.json - teams: true.
- teams.json - lab template with mesh topology.

## What teams.json declares

- Template "lab": memberSlots lead x1 + researcher x3; mesh topology with 2
  rounds and convergerRole lead.
- Task kind "analysis" flows through the lab template.
- Permissions: lead mutates (assign/dispatch/scale/retire), researchers report.
- Launch profile "researcher" launches Pi (deepseek-flash) in a new tab.

## Runtime organization

- Lead pane: dispatches the analysis task to the lab; each researcher reports
  once per round; the mesh round cap requires the lead to converge and finalize.
- Worker panes: three researcher sessions (newTab: true).

## Before launching

Replace launch-profile cwd with a real absolute path inside your project root,
and set the NATS servers env var from connection.serversEnv.
