# Sequential pipeline (strict stage order)

Work flows through fixed stages in order: design -> implement -> review. Only the
current stage may report; the next stage starts when the previous one reports.
The lead plans and dispatches but is not a pipeline stage.

## Files

- config.json - teams: true.
- teams.json - pipeline template with sequential topology.

## What teams.json declares

- Template "pipeline": memberSlots designer x1 + implementer x1 + reviewer x1;
  sequential topology.
- Bounds: exactly 3 members and 1 concurrent assignment, so items do not interleave.
- Task kind "pipeline-item" flows through the pipeline template.
- Permissions: lead dispatches and retires; stages are report-only.
- No launch profiles: this example shows topology order only.

## Runtime organization

- Lead pane: plans pipeline-items and dispatches them to the pipeline team.
- Stage panes: designer -> implementer -> reviewer. Each stage reads
  org.assignments, does its work, reports, and the next stage becomes the holder.
- The lead finalizes after the reviewer reports.

## Before launching

Set the NATS servers env var from connection.serversEnv. Add a launch profile to
teams.json if you want Manifold to provision the stage panes.
