export const SCHEMA_VERSION = 6;
// Force the bounded partial indexes: SQLite may otherwise choose retained history.
export const INBOX_QUERY = 'SELECT * FROM messages INDEXED BY inbox_pending WHERE recipient=? AND processed_at IS NULL AND seq>? ORDER BY seq LIMIT ?';
export const OUTBOX_QUERY = 'SELECT * FROM messages INDEXED BY outbox_pending WHERE sender=? AND published_at IS NULL AND processed_at IS NULL ORDER BY seq LIMIT 20';
export const OBSERVATION_QUERY = 'SELECT id FROM messages INDEXED BY observation_pending WHERE recipient=? AND observed_at IS NULL AND processed_at IS NULL ORDER BY seq LIMIT 20';
export const REVISION_QUERY = 'SELECT MAX(seq) AS revision FROM messages INDEXED BY inbox_pending WHERE recipient=? AND processed_at IS NULL';
export const COUNT_QUERY = 'SELECT COUNT(*) AS n FROM messages INDEXED BY pending_count WHERE processed_at IS NULL';
export const TEAMS_BLUEPRINT_COLUMN = "ALTER TABLE metadata ADD COLUMN blueprint TEXT NOT NULL DEFAULT ''";
export const HUMAN_ROLE_COLUMN = "ALTER TABLE metadata ADD COLUMN human_role TEXT NOT NULL DEFAULT ''";
export const POLICY_GENERATION_COLUMN = 'ALTER TABLE metadata ADD COLUMN policy_generation INTEGER NOT NULL DEFAULT 1';
export const ATTEMPT_GENERATION_COLUMN = 'ALTER TABLE attempts ADD COLUMN policy_generation INTEGER NOT NULL DEFAULT 1';
export const ATTEMPT_PID_COLUMN = 'ALTER TABLE attempts ADD COLUMN pid INTEGER';
export const ATTEMPT_PID_STARTED_COLUMN = 'ALTER TABLE attempts ADD COLUMN pid_started_at INTEGER';
// Multi-root claims: a claim scope is relative to a named workspace root. Additive and
// default-equivalent (existing rows read back as 'primary'); no version bump is needed
// because the column is ensured on every open, before the claim indexes are created.
export const CLAIM_ROOT_COLUMN = "ALTER TABLE claims ADD COLUMN root_name TEXT NOT NULL DEFAULT 'primary'";

// Pillar 1 (.dev/phase0-arch.md §3.3): a priority send is a NORMAL immutable messages row that
// carries a flag, plus one append-only audit row per accepted priority send. The column is
// additive with a default, so every existing row and every unflagged send keeps exactly the
// order, contents and accounting it has today; unread priority mail is never a prune candidate.
export const MESSAGES_PRIORITY_COLUMN = 'ALTER TABLE messages ADD COLUMN priority INTEGER NOT NULL DEFAULT 0';
// The separate ration: unread priority mail for ONE recipient. It never touches the 64-message
// peer count and the peer count never counts a priority row (see PEER_PENDING in store.ts).
export const PRIORITY_PENDING = 'SELECT COUNT(*) AS n FROM messages INDEXED BY priority_pending' +
  ' WHERE recipient=? AND priority=1 AND processed_at IS NULL';
export const PRIORITY_AUDIT_INSERT = 'INSERT INTO priority_sends(sender,recipient,message,reason,at) VALUES(?,?,?,?,?)';
export const PRIORITY_SCHEMA = `
CREATE INDEX IF NOT EXISTS priority_pending ON messages(recipient) WHERE priority=1 AND processed_at IS NULL;
CREATE TABLE IF NOT EXISTS priority_sends (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT NOT NULL, recipient TEXT NOT NULL,
  message TEXT NOT NULL UNIQUE, reason TEXT NOT NULL CHECK(length(trim(reason)) > 0), at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS priority_sends_sender ON priority_sends(sender,at);
CREATE TRIGGER IF NOT EXISTS immutable_priority_sends BEFORE UPDATE ON priority_sends
BEGIN SELECT RAISE(ABORT,'immutable priority send'); END;
CREATE TRIGGER IF NOT EXISTS retain_priority_sends BEFORE DELETE ON priority_sends
BEGIN SELECT RAISE(ABORT,'retained priority send audit'); END;
`;

// Pillar 2 (.dev/phase0-arch.md §2.2, §2.8): one retained row per configuration revision that
// actually came into force, and the durable per-transition affected-agent fence set. Additive
// tables only, so no version bump: an older runtime still compares generation equality, which
// is a superset of the fence test and therefore over-fences rather than under-fences.
// Pillar 2 (§2.5, §2.8): per-member permission grants — a durable state table plus the
// append-only event log, the same pairing as teams/teams_history. A grant may only ADD a
// capability the blueprint does not give that role, so this table can never narrow authority.
export const MEMBER_GRANT_SCHEMA = `
CREATE TABLE IF NOT EXISTS member_grants (
  agent TEXT NOT NULL,
  capability TEXT NOT NULL,
  scope_json TEXT NOT NULL DEFAULT '',
  granted_by TEXT NOT NULL,
  granted_at INTEGER NOT NULL,
  expires_at INTEGER,
  revoked_at INTEGER,
  request_id TEXT NOT NULL,
  PRIMARY KEY(agent, capability, scope_json)
) STRICT;
CREATE INDEX IF NOT EXISTS member_grants_active ON member_grants(agent, revoked_at);
CREATE TRIGGER IF NOT EXISTS immutable_member_grant_identity
BEFORE UPDATE OF agent,capability,scope_json ON member_grants
BEGIN SELECT RAISE(ABORT,'immutable member grant identity'); END;
CREATE TABLE IF NOT EXISTS member_grant_events (
  actor TEXT NOT NULL, request_id TEXT NOT NULL, digest TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('grant','revoke')),
  agent TEXT NOT NULL, capability TEXT NOT NULL, scope_json TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL,
  PRIMARY KEY(actor, request_id)
) STRICT;
CREATE INDEX IF NOT EXISTS member_grant_events_agent ON member_grant_events(agent, at);
CREATE TRIGGER IF NOT EXISTS immutable_member_grant_events BEFORE UPDATE ON member_grant_events
BEGIN SELECT RAISE(ABORT,'immutable grant event'); END;
CREATE TRIGGER IF NOT EXISTS retain_member_grant_events BEFORE DELETE ON member_grant_events
BEGIN SELECT RAISE(ABORT,'retained grant event'); END;
`;
export const POLICY_FENCE_SCHEMA = `
CREATE TABLE IF NOT EXISTS policy_revisions (
  generation INTEGER PRIMARY KEY,
  project TEXT NOT NULL,
  policy TEXT NOT NULL,
  blueprint TEXT NOT NULL,
  limits TEXT NOT NULL,
  document TEXT NOT NULL,
  reason TEXT NOT NULL,
  at INTEGER NOT NULL
) STRICT;
CREATE TRIGGER IF NOT EXISTS immutable_policy_revisions BEFORE UPDATE ON policy_revisions
BEGIN SELECT RAISE(ABORT,'immutable policy revision'); END;
CREATE TRIGGER IF NOT EXISTS retain_policy_revisions BEFORE DELETE ON policy_revisions
BEGIN SELECT RAISE(ABORT,'retained policy revision'); END;
CREATE TABLE IF NOT EXISTS policy_fences (
  generation INTEGER NOT NULL,
  agent TEXT NOT NULL,
  scope TEXT NOT NULL,
  reason TEXT NOT NULL,
  classification TEXT NOT NULL DEFAULT 'fallback',
  request_id TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL,
  PRIMARY KEY(generation, agent)
) STRICT;
CREATE INDEX IF NOT EXISTS policy_fences_agent ON policy_fences(agent, generation);
CREATE TRIGGER IF NOT EXISTS immutable_policy_fences BEFORE UPDATE ON policy_fences
BEGIN SELECT RAISE(ABORT,'immutable policy fence'); END;
CREATE TRIGGER IF NOT EXISTS retain_policy_fences BEFORE DELETE ON policy_fences
BEGIN SELECT RAISE(ABORT,'retained policy fence'); END;
`;
// One statement per guard: the live attempt, the active metadata and this agent's fence rows,
// left-joined so the fence set costs no second round trip (§2.2). One row per fence; the
// attempt/metadata columns repeat, and the caller reads them from the first row.
export const ATTEMPT_AUTHORITY_QUERY =
  'SELECT a.policy_generation AS attempt_generation, m.policy AS policy, m.blueprint AS blueprint,' +
  ' m.limits AS limits, m.policy_generation AS active_generation,' +
  ' f.generation AS fence_generation, f.scope AS fence_scope, f.reason AS fence_reason' +
  ' FROM attempts a CROSS JOIN metadata m' +
  ' LEFT JOIN policy_fences f ON f.agent=a.agent AND f.generation>a.policy_generation' +
  ' WHERE a.id=? AND a.agent=? AND a.session=? AND a.ended_at IS NULL AND m.singleton=1' +
  ' ORDER BY f.generation';
// A generation without a recorded revision was written by a runtime that classified nothing,
// so the guard treats it as R0 (fence every live attempt) instead of trusting silence.
export const POLICY_REVISION_EXISTS = 'SELECT generation FROM policy_revisions WHERE generation=?';

export const ORG_SCHEMA = `
CREATE TABLE IF NOT EXISTS teams (
  id TEXT PRIMARY KEY, template TEXT NOT NULL, name TEXT NOT NULL,
  topology_json TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('proposed','forming','active','draining','retired','archived')),
  blueprint_digest TEXT NOT NULL, created_by TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL,
  drained_at INTEGER, retired_at INTEGER, archived_at INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS teams_state ON teams(state,id);
CREATE INDEX IF NOT EXISTS teams_created_by ON teams(created_by);
CREATE TABLE IF NOT EXISTS team_members (
  team TEXT NOT NULL REFERENCES teams(id), agent TEXT NOT NULL, role TEXT NOT NULL,
  profile TEXT, joined_at INTEGER NOT NULL, left_at INTEGER,
  PRIMARY KEY(team,agent)
) STRICT;
CREATE INDEX IF NOT EXISTS team_members_active ON team_members(team,left_at,joined_at);
CREATE INDEX IF NOT EXISTS team_members_agent ON team_members(agent,left_at);
CREATE TABLE IF NOT EXISTS teams_history (
  team TEXT NOT NULL REFERENCES teams(id), seq INTEGER NOT NULL, event TEXT NOT NULL,
  detail TEXT NOT NULL, actor TEXT NOT NULL, request_id TEXT NOT NULL, digest TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY(actor,request_id), UNIQUE(team,seq)
) STRICT;
CREATE INDEX IF NOT EXISTS teams_history_team ON teams_history(team,seq);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, feature TEXT NOT NULL, kind TEXT NOT NULL, deps_json TEXT NOT NULL,
  body TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','ready','assigned','done','failed','cancelled')),
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS tasks_state ON tasks(state,id);
CREATE TABLE IF NOT EXISTS assignments (
  id TEXT PRIMARY KEY, parent TEXT REFERENCES assignments(id), task TEXT NOT NULL REFERENCES tasks(id),
  feature_revision TEXT NOT NULL, assigner TEXT NOT NULL, assignee TEXT NOT NULL,
  team TEXT NOT NULL REFERENCES teams(id), goal TEXT NOT NULL, exclusions TEXT NOT NULL,
  acceptance TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('assigned','reported','finalized','completion_sent','completed','failed','cancelled')),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS assignments_assignee_active ON assignments(assignee,state)
  WHERE state IN ('assigned','reported','finalized','completion_sent');
CREATE INDEX IF NOT EXISTS assignments_team_active ON assignments(team,state)
  WHERE state IN ('assigned','reported','finalized','completion_sent');
CREATE INDEX IF NOT EXISTS assignments_task ON assignments(task);
CREATE TABLE IF NOT EXISTS assignment_phases (
  assignment TEXT NOT NULL REFERENCES assignments(id), phase TEXT NOT NULL, detail TEXT NOT NULL,
  actor TEXT NOT NULL, request_id TEXT NOT NULL, digest TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY(actor,request_id)
) STRICT;
CREATE INDEX IF NOT EXISTS assignment_phases_assignment ON assignment_phases(assignment,at);
CREATE TABLE IF NOT EXISTS claims (
  id TEXT PRIMARY KEY, assignment TEXT NOT NULL REFERENCES assignments(id),
  kind TEXT NOT NULL CHECK(kind IN ('path','shared-resource')), scope TEXT NOT NULL,
  root_name TEXT NOT NULL DEFAULT 'primary',
  acquired_at INTEGER NOT NULL, released_at INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS claims_scope_active ON claims(scope) WHERE released_at IS NULL;
CREATE INDEX IF NOT EXISTS claims_root_active ON claims(root_name,scope) WHERE released_at IS NULL;
CREATE INDEX IF NOT EXISTS claims_assignment ON claims(assignment,released_at);
CREATE TABLE IF NOT EXISTS expectations (
  id TEXT PRIMARY KEY, owner TEXT NOT NULL,
  assignment TEXT NOT NULL REFERENCES assignments(id),
  awaited_phase TEXT NOT NULL CHECK(awaited_phase IN ('reported','finalized','completion_sent','completed')),
  deadline INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('waiting','fulfilled','escalated')),
  created_at INTEGER NOT NULL, resolved_at INTEGER
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS expectations_open
  ON expectations(assignment,awaited_phase,owner) WHERE state != 'fulfilled';
CREATE INDEX IF NOT EXISTS expectations_owner_state ON expectations(owner,state,deadline);
CREATE TABLE IF NOT EXISTS creation_intents (
  id TEXT PRIMARY KEY, team TEXT NOT NULL REFERENCES teams(id), template TEXT NOT NULL,
  members_json TEXT NOT NULL, proposed_by TEXT NOT NULL, state TEXT NOT NULL,
  reconciled_outcome TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS launches (
  id TEXT PRIMARY KEY, intent TEXT NOT NULL REFERENCES creation_intents(id),
  team TEXT NOT NULL REFERENCES teams(id), agent TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK(purpose IN ('create','scale')),
  profile TEXT NOT NULL, name TEXT NOT NULL, pane TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('requested','launching','launched','uncertain','failed')),
  failure_source TEXT CHECK(failure_source IS NULL OR failure_source IN ('inferred','definite')),
  claimed_at INTEGER,
  observed_name TEXT, observed_pane TEXT, detail TEXT,
  requested_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  UNIQUE(intent,agent)
) STRICT;
CREATE INDEX IF NOT EXISTS launches_intent ON launches(intent,state,id);
CREATE INDEX IF NOT EXISTS launches_team ON launches(team,state);
CREATE TABLE IF NOT EXISTS provisioned_panes (
  team TEXT NOT NULL REFERENCES teams(id), agent TEXT NOT NULL,
  pane TEXT NOT NULL, tab TEXT NOT NULL, created_at INTEGER NOT NULL,
  closed_at INTEGER, closed_by TEXT, close_request TEXT,
  release_requested_at INTEGER, release_actor TEXT, release_request TEXT,
  release_state TEXT CHECK(release_state IS NULL OR release_state IN ('planned','closed')),
  release_lease_until INTEGER, release_attempt TEXT,
  PRIMARY KEY(team,pane)
) STRICT;
CREATE INDEX IF NOT EXISTS provisioned_panes_open ON provisioned_panes(team,closed_at);
CREATE INDEX IF NOT EXISTS provisioned_panes_tab ON provisioned_panes(tab,closed_at);
CREATE TRIGGER IF NOT EXISTS immutable_provisioned_content BEFORE UPDATE OF team,agent,pane,tab,created_at ON provisioned_panes
BEGIN SELECT RAISE(ABORT,'immutable provisioned pane'); END;
CREATE TRIGGER IF NOT EXISTS immutable_closure BEFORE UPDATE OF closed_at,closed_by,close_request ON provisioned_panes
WHEN old.closed_at IS NOT NULL
BEGIN SELECT RAISE(ABORT,'immutable session closure'); END;
CREATE TRIGGER IF NOT EXISTS retain_provisioned_panes BEFORE DELETE ON provisioned_panes
BEGIN SELECT RAISE(ABORT,'retained provisioned pane'); END;
CREATE TABLE IF NOT EXISTS org_operations (
  actor TEXT NOT NULL, request_id TEXT NOT NULL, digest TEXT NOT NULL, result TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY(actor,request_id)
) STRICT;
CREATE TRIGGER IF NOT EXISTS immutable_team_content BEFORE UPDATE OF id,template,name,topology_json,blueprint_digest,created_by,created_at ON teams
BEGIN SELECT RAISE(ABORT,'immutable team content'); END;
CREATE TRIGGER IF NOT EXISTS require_team_creator BEFORE INSERT ON teams
WHEN NEW.created_by = ''
BEGIN SELECT RAISE(ABORT,'team creator required'); END;
CREATE TRIGGER IF NOT EXISTS retain_teams BEFORE DELETE ON teams
BEGIN SELECT RAISE(ABORT,'retained team history'); END;
CREATE TRIGGER IF NOT EXISTS immutable_member_content BEFORE UPDATE OF team,agent,role,profile,joined_at ON team_members
BEGIN SELECT RAISE(ABORT,'immutable team member content'); END;
CREATE TRIGGER IF NOT EXISTS retain_team_members BEFORE DELETE ON team_members
BEGIN SELECT RAISE(ABORT,'retained team member history'); END;
CREATE TRIGGER IF NOT EXISTS immutable_team_events BEFORE UPDATE ON teams_history
BEGIN SELECT RAISE(ABORT,'immutable team history'); END;
CREATE TRIGGER IF NOT EXISTS retain_team_events BEFORE DELETE ON teams_history
BEGIN SELECT RAISE(ABORT,'retained team history'); END;
CREATE TRIGGER IF NOT EXISTS immutable_task_content BEFORE UPDATE OF id,feature,kind,body,created_at ON tasks
BEGIN SELECT RAISE(ABORT,'immutable task content'); END;
CREATE TRIGGER IF NOT EXISTS retain_tasks BEFORE DELETE ON tasks
BEGIN SELECT RAISE(ABORT,'retained task history'); END;
CREATE TRIGGER IF NOT EXISTS immutable_assignment_content BEFORE UPDATE OF id,parent,task,feature_revision,assigner,assignee,team,goal,exclusions,acceptance,created_at ON assignments
BEGIN SELECT RAISE(ABORT,'immutable assignment content'); END;
CREATE TRIGGER IF NOT EXISTS retain_assignments BEFORE DELETE ON assignments
BEGIN SELECT RAISE(ABORT,'retained assignment history'); END;
CREATE TRIGGER IF NOT EXISTS immutable_phases BEFORE UPDATE ON assignment_phases
BEGIN SELECT RAISE(ABORT,'immutable assignment phase'); END;
CREATE TRIGGER IF NOT EXISTS retain_phases BEFORE DELETE ON assignment_phases
BEGIN SELECT RAISE(ABORT,'retained assignment phase'); END;
CREATE TRIGGER IF NOT EXISTS immutable_claim_content BEFORE UPDATE OF id,assignment,kind,scope,acquired_at ON claims
BEGIN SELECT RAISE(ABORT,'immutable claim content'); END;
CREATE TRIGGER IF NOT EXISTS retain_claims BEFORE DELETE ON claims
BEGIN SELECT RAISE(ABORT,'retained claim history'); END;
CREATE TRIGGER IF NOT EXISTS immutable_expectation_content BEFORE UPDATE OF id,owner,assignment,awaited_phase,deadline,created_at ON expectations
BEGIN SELECT RAISE(ABORT,'immutable expectation content'); END;
CREATE TRIGGER IF NOT EXISTS retain_expectations BEFORE DELETE ON expectations
BEGIN SELECT RAISE(ABORT,'retained expectation history'); END;
CREATE TRIGGER IF NOT EXISTS immutable_intent_content BEFORE UPDATE OF id,team,template,members_json,proposed_by ON creation_intents
BEGIN SELECT RAISE(ABORT,'immutable creation intent'); END;
CREATE TRIGGER IF NOT EXISTS retain_intents BEFORE DELETE ON creation_intents
BEGIN SELECT RAISE(ABORT,'retained creation intent'); END;
CREATE TRIGGER IF NOT EXISTS immutable_launch_content BEFORE UPDATE OF id,intent,team,agent,purpose,profile,name,requested_at ON launches
BEGIN SELECT RAISE(ABORT,'immutable launch content'); END;
-- 3e: a provisioned pane is recorded once, never rewritten.
CREATE TRIGGER IF NOT EXISTS immutable_launch_pane BEFORE UPDATE OF pane ON launches WHEN old.pane != ''
BEGIN SELECT RAISE(ABORT,'immutable launch pane'); END;
CREATE TRIGGER IF NOT EXISTS retain_launches BEFORE DELETE ON launches
BEGIN SELECT RAISE(ABORT,'retained launch history'); END;
CREATE TRIGGER IF NOT EXISTS immutable_org_receipts BEFORE UPDATE ON org_operations
BEGIN SELECT RAISE(ABORT,'immutable org receipt'); END;
CREATE TRIGGER IF NOT EXISTS retain_org_receipts BEFORE DELETE ON org_operations
BEGIN SELECT RAISE(ABORT,'retained org receipt'); END;
-- Pillar 5 gate decisions (additive, .dev/phase0-arch.md §1.5). Deny and flag only: the
-- allow path must stay write-free, so an older runtime simply never reads or writes this.
CREATE TABLE IF NOT EXISTS gate_decisions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT NOT NULL,
  stage TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK(verdict IN ('deny','flag')),
  code TEXT NOT NULL,
  reason TEXT NOT NULL,
  op TEXT NOT NULL,
  request_id TEXT NOT NULL,
  subject_digest TEXT NOT NULL,
  at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS gate_decisions_actor ON gate_decisions(actor,at);
CREATE INDEX IF NOT EXISTS gate_decisions_stage ON gate_decisions(stage,at);
CREATE TRIGGER IF NOT EXISTS immutable_gate_decisions BEFORE UPDATE ON gate_decisions
BEGIN SELECT RAISE(ABORT,'immutable gate decision'); END;
` + POLICY_FENCE_SCHEMA + MEMBER_GRANT_SCHEMA;

export const BASE_SCHEMA = `
CREATE TABLE metadata (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  version INTEGER NOT NULL, project TEXT NOT NULL, root TEXT NOT NULL, policy TEXT NOT NULL,
  limits TEXT NOT NULL DEFAULT '', human_role TEXT NOT NULL DEFAULT '',
  policy_generation INTEGER NOT NULL DEFAULT 1
) STRICT;
CREATE TABLE attempts (
  id TEXT PRIMARY KEY, agent TEXT NOT NULL, session TEXT NOT NULL,
  started_at INTEGER NOT NULL, ended_at INTEGER,
  policy_generation INTEGER NOT NULL DEFAULT 1,
  pid INTEGER, pid_started_at INTEGER
) STRICT;
CREATE UNIQUE INDEX live_agent ON attempts(agent) WHERE ended_at IS NULL;
CREATE TABLE messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
  sender TEXT NOT NULL, recipient TEXT NOT NULL, conversation TEXT NOT NULL,
  correlation TEXT, body TEXT NOT NULL, created_at INTEGER NOT NULL,
  published_at INTEGER, observed_at INTEGER, processed_at INTEGER,
  priority INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX inbox_pending ON messages(recipient,seq) WHERE processed_at IS NULL;
CREATE INDEX observation_pending ON messages(recipient,seq) WHERE observed_at IS NULL AND processed_at IS NULL;
CREATE INDEX outbox_pending ON messages(sender,seq) WHERE published_at IS NULL AND processed_at IS NULL;
CREATE INDEX pending_count ON messages(seq) WHERE processed_at IS NULL;
CREATE INDEX history_sender ON messages(sender,seq);
CREATE INDEX history_recipient ON messages(recipient,seq);
CREATE TABLE operations (
  actor TEXT NOT NULL, request_id TEXT NOT NULL, digest TEXT NOT NULL,
  message_id TEXT NOT NULL REFERENCES messages(id), result TEXT NOT NULL,
  PRIMARY KEY(actor,request_id)
) STRICT;
CREATE TRIGGER immutable_content BEFORE UPDATE OF id,seq,sender,recipient,conversation,correlation,body,created_at ON messages
BEGIN SELECT RAISE(ABORT,'immutable message content'); END;
CREATE TRIGGER retain_messages BEFORE DELETE ON messages
WHEN OLD.processed_at IS NULL
BEGIN SELECT RAISE(ABORT,'retained unread message'); END;
CREATE TRIGGER immutable_receipts BEFORE UPDATE ON operations
BEGIN SELECT RAISE(ABORT,'immutable operation receipt'); END;
CREATE TRIGGER retain_receipts BEFORE DELETE ON operations
WHEN (SELECT processed_at FROM messages WHERE id=OLD.message_id) IS NULL
BEGIN SELECT RAISE(ABORT,'retained operation receipt for unread mail'); END;
`;

export const SCHEMA = BASE_SCHEMA + ORG_SCHEMA;
// One writer shape for a recorded gate decision; the front door supplies every value.
export const GATE_DECISION_INSERT =
  'INSERT INTO gate_decisions(actor,stage,verdict,code,reason,op,request_id,subject_digest,at) VALUES(?,?,?,?,?,?,?,?,?)';


// v4: first-class team rooms. One message + per-member deliveries; observers read-only.
export const ROOM_SCHEMA = `
CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  team TEXT NOT NULL UNIQUE REFERENCES teams(id),
  created_at INTEGER NOT NULL,
  closed_at INTEGER
) STRICT;
CREATE TABLE IF NOT EXISTS room_messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  room TEXT NOT NULL REFERENCES rooms(id),
  sender TEXT NOT NULL,
  conversation TEXT NOT NULL,
  correlation TEXT,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS room_messages_room ON room_messages(room, seq);
CREATE TABLE IF NOT EXISTS room_deliveries (
  message TEXT NOT NULL REFERENCES room_messages(id) ON DELETE CASCADE,
  recipient TEXT NOT NULL,
  observed_at INTEGER,
  processed_at INTEGER,
  published_at INTEGER,
  PRIMARY KEY (message, recipient)
) STRICT;
CREATE INDEX IF NOT EXISTS room_delivery_pending ON room_deliveries(recipient, processed_at);
CREATE TABLE IF NOT EXISTS room_readers (
  room TEXT NOT NULL REFERENCES rooms(id),
  agent TEXT NOT NULL,
  granted_at INTEGER NOT NULL,
  revoked_at INTEGER,
  PRIMARY KEY (room, agent)
) STRICT;
-- Pillar 3 (3a): the durable per-member-per-room read position behind room.read {unreadOnly}.
-- Mutable bookkeeping, so no immutability trigger; the advance itself is monotonic (MAX).
CREATE TABLE IF NOT EXISTS room_cursors (
  room TEXT NOT NULL REFERENCES rooms(id),
  agent TEXT NOT NULL,
  seq INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (room, agent)
) STRICT;
CREATE TABLE IF NOT EXISTS room_operations (
  actor TEXT NOT NULL,
  request_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  result TEXT NOT NULL,
  message_id TEXT NOT NULL,
  PRIMARY KEY (actor, request_id)
) STRICT;
`;