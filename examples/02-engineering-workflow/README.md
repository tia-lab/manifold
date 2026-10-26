# Engineering workflow (hub squad)

Full team management: the lead plans and dispatches features and fixes to a hub
squad, engineers implement and report, the lead finalizes, and a reviewer can be
assigned. Optionally Manifold launches the worker Pi sessions into panes.

## Files

- config.json - teams: true, so teams.json is loaded.
- teams.json - the squad template, task kinds, permissions, launch profiles.

## What config.json declares

- Roles: lead, engineer, reviewer with same-team routing.
- teamIds: ["squad"].
- Agents: lead, eng-1, eng-2, rev-1 (eng-* and rev-1 report to lead).

## What teams.json declares

- Template "squad": memberSlots lead x1 + engineer x2 + reviewer x1; hub topology
  with the lead as converger (workers report to the hub, the hub finalizes).
- Task kinds feature, fix, review, all dispatched through the squad template.
- Permissions: only lead mayAssign/mayDispatch/mayCreateTeam/mayScaleTeam/
  mayRetireTeam; engineer and reviewer are read/report only.
- Launch profiles: engineer (newTab: true) and reviewer (tab "review") - both
  launch Pi with model deepseek-flash.
- Deadlines: each phase (reported, finalized, completion_sent) is 10 minutes.

## Runtime organization

- Lead pane: plans features, dispatches tasks, assigns to engineers/reviewer.
- Worker panes: engineer sessions in a new tab (2x2), reviewer in the "review" tab.
- Assignment lifecycle: assigned -> reported -> finalized -> completion_sent ->
  completed. The lead reads org.assignments and follows nextAction.

## Before launching

Replace launch-profile cwd with a real absolute path inside your project root,
and set the NATS servers env var from connection.serversEnv.
