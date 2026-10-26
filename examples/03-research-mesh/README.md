# Research mesh (parallel + convergence)

Independent researchers work on a question in parallel; mesh rounds let each
member report, then the lead (converger) closes the round and decides. Good for
multi-source analysis, literature surveys, or competing hypotheses.

## File

- project.json - one inline object with the embedded teams object.

## What the teams object declares

- Template "lab": memberSlots lead x1 + researcher x3; mesh topology with 2
  rounds and convergerRole lead.
- Task kind "analysis" flows through the lab template.
- Permissions: lead mutates (assign/dispatch/scale/retire), researchers report.
- Launch profile "researcher" launches Pi (deepseek-flash) in a new tab with
  relative cwd ".".

## Runtime organization

- Lead pane: dispatches the analysis task to the lab; each researcher reports
  once per round; the mesh round cap requires the lead to converge and finalize.
- Worker panes: three researcher sessions (newTab: true).

## Before launching

Set the launch-profile cwd to the intended in-root directory and the NATS servers
env var from connection.serversEnv.
