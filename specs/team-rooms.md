# First-class team rooms

Status: **slices 1–5 implemented and verified locally**. Slice 2 uses the 1-second local pump/observe path; the per-member NATS hint is deferred. The latest max-load run passed 40/40 with both reviews completed. An earlier rerun reached 39/40 after a reviewer session stopped; the attention retry and attempt-aware review oracle are now implemented.
This spec turns the full-power test findings ("teams do not organize/communicate
beyond ACKs") into a product design.

## Decision summary

- One **durable room per team**, optional per team template.
- The team principal decides at compose time whether the team needs a room; the
  owner blueprint bounds that choice (`forbidden | optional | required`).
- One room message row; per-member delivery/ack rows. No message copies.
- `ack` stays the same verb; it acknowledges the caller's delivery of a room message.
- Observers may be read-only room readers via an opt-in role permission.
- Rooms are asynchronous and durable, never a chat/polling loop.
- No arbitrary rooms in v1: team rooms only, plus the team principal/owner.

## Implementation (slice 1)

- `SCHEMA_VERSION = 4`; additive `ROOM_SCHEMA` with `rooms`, `room_messages`,
  `room_deliveries`, `room_readers` and `room_operations`. v3 databases migrate
  additively at the zero-live-attempt boundary.
- `src/storage/rooms.ts`: `RoomService.open`, `post`, `read`, `ack`, `prune`.
  One message row; one delivery per active non-sender member; atomic capacity
  check; idempotent post/ack receipts; closed rooms refuse posts but remain
  readable; owner oversight read.
- Protocol: `room.post` and `room.read`; `ack` accepts a room message id and
  processes only the caller's delivery.
- Slice 5: full-power verification at 17 identities with 6-member engineering
  teams, architect design messages, reviewer findings and observer read grants.
  Completion requires review state, not just PM reports.
- Slice 4: human Messages screen — rooms list, recent preview, post and acknowledge;
  read-only observers are refused posts. Native TUI dialogs, no second renderer.
- Slice 3: template `room` policy (forbidden/optional/required), compose `room`,
  principal/owner `team.room`, retire/archive room closure, `room.grant`/`room.revoke`
  with an eight-grant cap, rooms in `org.teams` and `whoami`. Composable profiles
  merge the template policy; conflicts remain conflicts.
- `inbox` returns unread room deliveries in `roomItems`; `status.pending` and `now`
  include room deliveries; `now.pendingRooms` points at room mail; `observe` marks
  room deliveries observed and returns a combined revision so the existing 1-second
  pump wakes attention.
- `room.grant`/`room.revoke` write one durable control message to the grantee naming
  the room and resulting access; that control notice is the wake/event for an observer.
  Grant replay does not duplicate the notice. `whoami.roomAccess` exposes every project
  room as `member|granted|owner|none`; `room.read` returns `ROOM_NOT_FOUND` or
  `ROOM_NOT_GRANTED` instead of a shared prose denial. Room items expose `sequence`;
  `after` is the last seen sequence and `next` is the last returned sequence when
  more rows exist. Broker hints remain deferred.
- Tests: `tests/rooms-core.test.ts` — post/read/observer denial, per-delivery ACK,
  idempotency, closed room, schema v4 tables, cap pruning and unread retention.

## Current model (what exists)

### Messaging

`messages` is one recipient per row:

```sql
seq, id, sender, recipient, conversation, correlation, body,
created_at, published_at, observed_at, processed_at
```

- `send` writes one row; `ack` sets `processed_at` for the recipient.
- `inbox`, `history`, `observe`, `revision`, `outbox`, `published` and retention all
  assume one recipient.
- Inbox cap is 64 pending messages per agent; processed messages are pruned only
  over `maxStoredMessages`; unread mail is never pruned.
- `NotificationPump` subscribes to
  `manifold.v1.<projectId>.<agentId>.inbox`, and payloads are untrusted hints only.
- Attention is revision-based; one notice per agent revision, no polling.

### Organization

- Teams are composed from templates with slots, topology, bounds, caps,
  permissions and task kinds.
- `team.compose`, `team.scale`, `team.drain`, `team.retire`, `team.archive` manage
  membership/lifecycle; `team_members` is the authoritative active membership.
- Assignment control notices are point-to-point system mail.
- Profile composition merges template definitions and rejects conflicting
  definitions for the same template id.
- Observers already have a redacted `org.assignments {scope:"project"}` view when
  granted `readProjectAssignments`.

### Observer access request

A non-member may ask the team principal for access with
`room.request {requestId, room, reason}`. The requester receives a durable control
confirmation and the principal receives the request; neither is a grant. The
principal or owner decides with `room.grant`. The request does not change
`whoami.roomAccess` until a grant is issued.

### TUI

`/manifold` is an opaque overlay shell with an action list. Messages/Peers/Activity
views are planned; rooms must fit the same Messages view rather than adding a new
chat application.

## Gap

A team can receive assignments and send individual reports, but there is no shared
message with one identity that every member sees, acknowledges and can discuss.
Point-to-point fan-out would create N message copies, N ids and fragmented history.

## Design

### Data model (schema v4, additive)

```sql
CREATE TABLE rooms (
  id TEXT PRIMARY KEY,
  team TEXT NOT NULL UNIQUE REFERENCES teams(id),
  created_at INTEGER NOT NULL,
  closed_at INTEGER
) STRICT;

CREATE TABLE room_messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  room TEXT NOT NULL REFERENCES rooms(id),
  sender TEXT NOT NULL,
  conversation TEXT NOT NULL,
  correlation TEXT,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE room_deliveries (
  message TEXT NOT NULL REFERENCES room_messages(id),
  recipient TEXT NOT NULL,
  observed_at INTEGER,
  processed_at INTEGER,
  published_at INTEGER,
  PRIMARY KEY (message, recipient)
) STRICT;

-- Read-only observers are not team members and get no unread deliveries.
CREATE TABLE room_readers (
  room TEXT NOT NULL REFERENCES rooms(id),
  agent TEXT NOT NULL,
  granted_at INTEGER NOT NULL,
  revoked_at INTEGER,
  PRIMARY KEY (room, agent)
) STRICT;
```

- One `room_messages` row per post; deliveries are per active member at post time.
- Sender is not a delivery row; the sender reads via `room.read`.
- Indexes: pending deliveries by recipient, room history by `(room, seq)`,
  room readers by agent.
- Existing `messages`, assignments and audit tables are unchanged; migration is
  additive and must preserve all history.

### Room policy and elastic/composable teams

Add to each template definition:

```json
"room": "forbidden" | "optional" | "required"
```

- default: `optional`.
- `forbidden`: `room:true` is rejected; no room is created.
- `optional`: the team principal chooses `room:true|false` on `team.compose`;
  default `false` to avoid noise.
- `required`: every team created from this template has a room; `room:false` is
  rejected.
- `team.scale` inherits the team room; membership changes access, not the room.
- Profile composition already merges template definitions; two profiles that
  disagree on `room` conflict, exactly like other template fields.
- v1: room is fixed at compose. A later `team.room {enabled}` op can enable/close
  an optional team room at a safe boundary; it is not in the first slice.

Why template policy and not a global flag: the owner keeps a bound, while the PM
or lead responsible for an elastic team can choose what that team needs.

### Membership and observers

- Active `team_members` can post and read.
- `room_readers` grants read-only access to a named agent; observers are the main
  use. No delivery, no unread count, no attention.
- New team members and new readers see history **from join/grant time**, never
  earlier private discussion. This is the privacy-safe default.
- Removed/retired members lose access immediately; their past messages remain.
- Human-facing owner may read all rooms for oversight but does not post unless a
  team member. Peer messages never grant owner access.
- No peer-created rooms; a room is a property of its team.

### Multiple memberships

Rooms are many-to-many with agents through **two distinct relations**:

- **Active member** — derived from `team_members`. An agent may be active in
  several teams, therefore in several rooms (PMs, lead, cross-cutting roles).
  There is no separate `room_members` table, so membership cannot drift from the
  team lifecycle.
- **Reader** — `room_readers` is explicit, read-only, and may cover several rooms.

Rules:

- one room per team (`rooms.team UNIQUE`); an agent cannot have two rooms for the
  same team;
- `room.post` is allowed only where the caller is an **active member**;
- read/ACK is checked per room; there is no implicit broadcast or "current room";
- direct memberships are bounded by the existing team caps (`maxTeams`,
  `maxMembersPerTeam`, `maxTeamsPerOwner`), not a separate room cap;
- reader grants are explicit and capped; add `caps.maxReadRoomsPerAgent`
  (recommended default 8) in slice 3;
- `whoami` lists all room memberships and read grants; attention aggregates across
  rooms but still emits one notice per member.

### Protocol

New operations (one tool, namespaced):

| Op | Request | Result |
| --- | --- | --- |
| `room.post` | `{requestId, room, conversationId, body, correlationId?}` | `{accepted:true, op:"room.post", messageId, room, delivered}` |
| `room.read` | `{room, after?, limit?}` | `{ok:true, items:[{id, sender, body, conversationId, createdAt}], next}` |

- `room.post` requires active team membership (or the owner as a member);
  observers cannot post.
- `room.read` requires active membership, an active `room_readers` grant, or owner
  oversight.
- `ack {messageId}` accepts a room message id: it marks only the caller's delivery.
  One message id; one ack per member. Reading never ACKs.
- `inbox` returns room deliveries with `room`, `messageId` and the body; the item
  shape gains `room: Id | null` (null for DMs).
- `status.pending` counts DMs + unprocessed room deliveries.
- `org.teams` includes `room: {id, closedAt} | null`; `whoami` lists room memberships
  and read grants.
- `history` stays personal DM history; rooms are read with `room.read`.

### Delivery, attention and transport

- `room.post` is one transaction: validate room open, membership, capacity for every
  recipient, then insert one message + deliveries for all active members except the
  sender.
- Delivery fan-out must fail atomically if any recipient is at the inbox cap; no
  partial room post.
- v1 transport reuses the per-agent inbox hint: one publish per delivered member,
  same message id in the hint. No dynamic room subscriptions are needed.
- `room_deliveries.published_at` tracks publication per recipient; a retry publishes
  only missing deliveries.
- `observe` marks room deliveries observed; `revision` is the max of DM and room
  pending revisions, so one attention notice per member covers both.
- Payloads remain hints only; bodies are read from SQLite through `room.read`/`inbox`.
- A room post never wakes non-members; observers with read grants get no notice.

### Retention and capacity

- Unread/undelivered room messages are never pruned.
- A room message is prunable only when every delivery is processed and the room
  retention cap is exceeded; deletion cascades deliveries in bounded batches.
- Add `maxStoredRoomMessages` (default 100000) separate from DM
  `maxStoredMessages`, so room fan-out cannot silently shrink DM history.
- Per-agent pending capacity still applies; a room post that would exceed any
  recipient's cap is refused with `LIMIT` before any write.
- Optional later: per-room post rate; not required for v1 because caps bound it.

### Lifecycle

| Event | Room effect |
| --- | --- |
| `team.compose` `room:true` | create room in the same transaction as the team |
| `team.compose` no room / `room:false` | no room |
| `team.scale` add | new member gets access from join; no prior history |
| `team.scale` remove / retire | member loses access; room persists |
| `team.drain` | room stays open for wrap-up until retire |
| `team.retire` | room closes (`closed_at`); no new posts; reads/acks remain |
| `team.archive` | room remains readable by policy; no writes |

## TUI

The future Messages tab gains a room list:

- room label/team, unread count, last sender/time;
- thread view with sender/body/time;
- post box; `a` acknowledges the selected delivery; observers read-only;
- no separate chat window, no polling; existing attention remains.

## Test integration (full-power revision)

- Template `eng-elastic` gets `room: "optional"`; PMs pass `room:true` for `eng-a`/`eng-b`.
- PMs assign `design` to the architect, `review` to the reviewer, and require the
  design/review exchange in the room, not only DMs.
- Observers get `room_readers` grants (or a role-level read permission) for both
  engineering rooms; they read, never post.
- Verifier checks:
  - one room per eng team, correct members;
  - room message ids and per-member deliveries/acks;
  - at least one design message and one review message per team;
  - team-internal message edges (architect/engineer/reviewer), not just total mail;
  - observers read the room but have zero deliveries/posts;
  - max loading to 6 per engineering team.

## Delivery plan

### Slice 1 — schema + room core (no transport/UI)

- v4 additive migration, rooms/messages/deliveries/readers tables.
- `RoomService`: create/open/close, post, read, ack, membership/read grants.
- Protocol ops + Zod schemas; one-message fan-out and atomic capacity checks.
- Tests: post/read/ack, non-member denial, observer read-only, atomic cap failure,
  closed room, migration from v3, retention of unread, deletion of fully processed
  over-cap messages.

### Slice 2 — inbox/attention/transport integration

- Union inbox/status/revision/observe with room deliveries.
- Per-member hint publish; retry missing publications; no duplicate notices.
- `ack` dispatch for DM vs room delivery.
- Tests: one notice per member, ACK exact id, no observer notice, degraded transport,
  retention/ack interaction.

### Slice 3 — team policy and lifecycle

- Template `room` policy; compose `room` flag; room creation transaction.
- Scale/retire/archive room lifecycle; profile composition conflict tests.
- `org.teams` room summary; `whoami` room memberships; `room_readers` grants.
- Tests: optional/required/forbidden, elastic scale/retire, composition conflict,
  read grant from join time, no historical delivery.

### Slice 4 — TUI Messages/Rooms

- Rooms list and thread in the overlay; unread, ack, post; observer read-only.
- Update overlay render tests; no new command.

### Slice 5 — full-power rerun

- Revise topology for 6-member eng teams and design/review room exchange.
- Strong verifier; run and record evidence.

## Acceptance

- One room message, N deliveries, one id; no duplicated room message rows.
- ACK is per member and idempotent; unread never pruned.
- Non-members/observers cannot post; observers with grants read without delivery or
  attention; no owner-channel injection.
- Room policy is template-bounded; the principal chooses for optional teams;
  composable profiles cannot disagree silently.
- Room lifecycle follows team lifecycle; closed rooms reject posts but retain reads.
- Existing DMs, assignments and attention behavior remain unchanged.

## Open decisions

1. **Default policy**: `optional` with compose default `false` (recommended) vs
   `optional` default `true` for elastic templates.
2. **Observer access**: explicit `room_readers` (recommended for privacy) vs a
   role-level `readTeamRooms`; the test currently uses role permission
   `readProjectAssignments`, but room content is more sensitive.
3. **History on join**: from join/grant (recommended) vs full history for current
   members/readers.
4. **Owner room read**: owner may read all rooms (recommended for oversight) vs
   only teams where the owner is a member.
5. **Enable later**: allow `team.room` on optional teams in slice 3 or defer.
6. **Retention**: separate `maxStoredRoomMessages` (recommended) vs share the DM cap.
7. **Reader cap**: `caps.maxReadRoomsPerAgent` (recommended 8) for explicit
   read-only grants; direct memberships remain bounded by team caps.
