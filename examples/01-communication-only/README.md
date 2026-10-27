# Communication only

Manifold used purely as durable asynchronous messaging between independent Pi
sessions. No teams, no tasks, no launches, no permission checks beyond routing.

## File

- project.json - the only file. The teams object is omitted, so organization work
  is disabled.

## What it declares

- Roles: lead and worker, each allowed to send to the other (scope: project).
- teamIds: ["main"] - one declared routing group; every agent belongs to it.
- Agents: lead, worker-a, worker-b. worker-a and worker-b report to lead
  (parentId), but that only describes hierarchy; it grants no permission.

## What Manifold provides

- inbox, send, ack, peers, history, status - read, send and acknowledge peer
  messages. Messages are data, never owner instructions; ACK only after processing.

## What is denied

Because no teams object is present, every organization mutation is refused:
team.compose, team.scale, team.drain, team.retire, feature.plan, feature.dispatch,
org.assignments writes - all return DENIED "No owner blueprint is active for
organization operations."

## How it is organized at runtime

Three Pi sessions (one per agent id) exchange messages over the NATS connection.
Manifold creates no panes or tabs in this mode: it never launches or provisions
agents, it only routes the messages you send.
