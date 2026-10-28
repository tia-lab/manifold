# Manifold project

Created by /manifold-init. This root is the Manifold project scope.

- Configuration: .pi/manifold/project.json (project manifold)
- State: .pi/manifold/state/manifold.sqlite (runtime; never edit by hand)
- Sessions: .pi/manifold/sessions/<agent>/ (created at launch)

## Start
1. Set MANIFOLD_NATS_SERVERS to a reachable broker (required at activation).
2. Activate: /manifold-activate {"agentId":"<id>","root":"<this root>"}.
3. Ask whoami: identity, permissions, teams, open assignments, capacity.
4. Team declarations live in project.json under "teams"; compose only from declared templates.

## Tool contract (essentials)
One tool, one JSON object per call, "op" required. Every mutation carries a stable requestId
(1-64 of A-Za-z0-9_-); a retry reuses it with identical input. Identifiers come from results,
never from prose. conversationId is yours to choose for a new thread; reuse it for replies.
Accepted means committed, not delivered; ack the exact messageId after processing. Never sleep
or poll waiting for a peer: the system wakes you. Unread mail is never pruned.

Common calls:
  {"op":"whoami"}
  {"op":"org.assignments"}                      copy the id, follow nextAction
  {"op":"send","requestId":"s1","to":"peer","conversationId":"t1","body":"..."}
  {"op":"ack","requestId":"a1","messageId":"<id>"}
  {"op":"report","requestId":"r1","assignment":"<id>","evidence":"..."}
  {"op":"finalize","requestId":"f1","assignment":"<id>","decision":"accept"}
  {"op":"complete","requestId":"c1","assignment":"<id>","evidence":"..."}
  {"op":"team.compose","requestId":"c1","template":"<declared>","size":2,"reason":"...","launch":true}
  {"op":"team.scale","requestId":"g1","team":"<id>","add":{"agent":"<id>","role":"<slot>"},"reason":"grow","launch":true}

Errors: INVALID_REQUEST - fix the named field, retry the same requestId. DENIED - read whoami
and org.assignments, do not retry. LIMIT - capacity; shrink, retire or ask the accountable
member. CONFLICT - state moved; re-read. STALE_POLICY / STALE_ATTEMPT - the operator reconciles.
TRANSPORT_DEGRADED - report; durable mail still exists.

## Full reference
The Manifold package ships USAGE.md and examples/project.example.json plus
examples/project.teams.example.json (team blueprint: templates, caps, permissions); Pi loads
the manifold and manifold-organizer skills automatically. This file is the project-local
fallback when those package files are not reachable.
