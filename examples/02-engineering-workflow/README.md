# Engineering workflow (hub squad)

Full team management: the lead plans and dispatches features and fixes to a hub
squad, engineers implement and report, the lead finalizes, and a reviewer can be
assigned. Optionally Manifold launches the worker Pi sessions into panes.

## File

- project.json - one inline object containing the compact profile, projectId and
  the embedded teams object.

## What it declares

- Roles: lead, engineer, reviewer with same-team routing.
- teamIds: ["squad"].
- Agents: lead, eng-1, eng-2, rev-1 (eng-* and rev-1 report to lead).
- Template "squad": memberSlots lead x1 + engineer x2 + reviewer x1; hub topology
  with the lead as converger (workers report to the hub, the hub finalizes).
- Task kinds feature, fix, review, all dispatched through the squad template.
- Permissions: only lead holds full scope (mayAssign, mayDispatch, compose, scale,
  retireOwn); engineer and reviewer are read/report only.
- Launch profiles: engineer (newTab: true) and reviewer (tab "review") - both
  launch Pi with model deepseek-flash and relative cwd ".".
- Deadlines: each phase (reported, finalized, completion_sent) is 10 minutes.

## Runtime organization

- Lead pane: plans features, dispatches tasks, assigns to engineers/reviewer.
- Worker panes: engineer sessions in a new tab (2x2), reviewer in the "review" tab.
- Assignment lifecycle: assigned -> reported -> finalized -> completion_sent ->
  completed. The lead reads org.assignments and follows nextAction.

## Before launching

Set each launch-profile cwd to the intended in-root directory (or leave "." for the
project root), and set the NATS servers env var from connection.serversEnv.
