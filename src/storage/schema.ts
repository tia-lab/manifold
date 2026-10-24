export const SCHEMA_VERSION = 1;
// Force the bounded partial indexes: SQLite may otherwise choose retained history.
export const INBOX_QUERY = 'SELECT * FROM messages INDEXED BY inbox_pending WHERE recipient=? AND processed_at IS NULL AND seq>? ORDER BY seq LIMIT ?';
export const OUTBOX_QUERY = 'SELECT * FROM messages INDEXED BY outbox_pending WHERE sender=? AND published_at IS NULL AND processed_at IS NULL ORDER BY seq LIMIT 20';
export const OBSERVATION_QUERY = 'SELECT id FROM messages INDEXED BY observation_pending WHERE recipient=? AND observed_at IS NULL AND processed_at IS NULL ORDER BY seq LIMIT 20';
export const REVISION_QUERY = 'SELECT MAX(seq) AS revision FROM messages INDEXED BY inbox_pending WHERE recipient=? AND processed_at IS NULL';
export const COUNT_QUERY = 'SELECT COUNT(*) AS n FROM messages INDEXED BY pending_count WHERE processed_at IS NULL';
export const SCHEMA = `
CREATE TABLE metadata (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  version INTEGER NOT NULL, project TEXT NOT NULL, root TEXT NOT NULL, policy TEXT NOT NULL
) STRICT;
CREATE TABLE attempts (
  id TEXT PRIMARY KEY, agent TEXT NOT NULL, session TEXT NOT NULL,
  started_at INTEGER NOT NULL, ended_at INTEGER
) STRICT;
CREATE UNIQUE INDEX live_agent ON attempts(agent) WHERE ended_at IS NULL;
CREATE TABLE messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
  sender TEXT NOT NULL, recipient TEXT NOT NULL, conversation TEXT NOT NULL,
  correlation TEXT, body TEXT NOT NULL, created_at INTEGER NOT NULL,
  published_at INTEGER, observed_at INTEGER, processed_at INTEGER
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
BEGIN SELECT RAISE(ABORT,'retained message history'); END;
CREATE TRIGGER immutable_receipts BEFORE UPDATE ON operations
BEGIN SELECT RAISE(ABORT,'immutable operation receipt'); END;
CREATE TRIGGER retain_receipts BEFORE DELETE ON operations
BEGIN SELECT RAISE(ABORT,'retained operation receipt'); END;
`;
