import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { requireThat, safeError } from '../errors.ts';
import { digest, projectRoot, safePath } from '../policy.ts';
import { ReleaseRequestSchema, ReleaseResultSchema } from '../types/storage.ts';
import type { ReleaseResult } from '../types/storage.ts';

// Operator-only release audit shared by the active Store and the pre-migration
// recovery path. Append-only: an attempt release is evidence, never rewritten.
export const RELEASES_SCHEMA = `
CREATE TABLE IF NOT EXISTS releases (
  agent TEXT NOT NULL, attempt TEXT NOT NULL, released_by TEXT NOT NULL,
  request_id TEXT NOT NULL, reason TEXT, at INTEGER NOT NULL,
  PRIMARY KEY(agent, request_id)
) STRICT;
CREATE INDEX IF NOT EXISTS releases_agent ON releases(agent,at);
CREATE TRIGGER IF NOT EXISTS immutable_releases BEFORE UPDATE ON releases
BEGIN SELECT RAISE(ABORT,'immutable release audit'); END;
CREATE TRIGGER IF NOT EXISTS retain_releases BEFORE DELETE ON releases
BEGIN SELECT RAISE(ABORT,'retained release audit'); END;
`;

/**
 * Release one agent attempt without constructing Store or running schema
 * migration. This is the recovery path for a database whose only blocker is a
 * stranded live attempt. It is operator-only, exact-agent, and audited.
 */
export function releaseAttemptAtRoot(rootInput: string, input: unknown): ReleaseResult {
  try {
    const root = projectRoot(rootInput);
    const request = ReleaseRequestSchema.parse(input);
    const path = safePath(root, '.pi/manifold/state/manifold.sqlite');
    for (const suffix of ['-wal', '-shm']) safePath(root, '.pi/manifold/state/manifold.sqlite' + suffix);
    requireThat(existsSync(path), 'STORAGE_UNAVAILABLE', 'No existing database; activate once before releasing.');
    const database = new DatabaseSync(path, { timeout: 5000 });
    try {
      database.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
      database.exec(RELEASES_SCHEMA);
      const metadata = database.prepare('SELECT project,root FROM metadata WHERE singleton=1').get() as
        { project?: string; root?: string } | undefined;
      requireThat(metadata, 'STORAGE_UNAVAILABLE', 'Unknown database; refusing recovery without metadata.');
      requireThat(String(metadata.root) === root, 'STORAGE_UNAVAILABLE',
        'Stored root differs; a release cannot target another project root.');
      const live = database.prepare(
        'SELECT id FROM attempts WHERE agent=? AND ended_at IS NULL').get(request.agentId) as
        { id?: string } | undefined;
      if (!live) {
        const prior = database.prepare(
          "SELECT * FROM releases WHERE agent=? AND released_by='operator' ORDER BY at DESC LIMIT 1")
          .get(request.agentId) as Record<string, unknown> | undefined;
        requireThat(prior, 'STALE_ATTEMPT', 'No live attempt for this agent; nothing to reconcile.');
        database.exec('ROLLBACK');
        return ReleaseResultSchema.parse({ ok: true, agent: prior.agent, attempt: prior.attempt,
          requestId: prior.request_id, at: Number(prior.at), reason: prior.reason ?? undefined, replay: true });
      }
      requireThat(live.id, 'STORAGE_UNAVAILABLE', 'Live attempt is missing its identity.');
      const attemptId = String(live.id);
      const at = Date.now(), requestId = 'release-' + attemptId + '-' + digest({ agent: request.agentId, at }).slice(0, 12);
      database.prepare('UPDATE attempts SET ended_at=? WHERE id=? AND agent=? AND ended_at IS NULL')
        .run(at, attemptId, request.agentId);
      database.prepare('INSERT INTO releases(agent,attempt,released_by,request_id,reason,at) VALUES(?,?,?,?,?,?)')
        .run(request.agentId, attemptId, 'operator', requestId, request.reason ?? null, at);
      database.exec('COMMIT');
      return ReleaseResultSchema.parse({ ok: true, agent: request.agentId, attempt: attemptId,
        requestId, at, reason: request.reason, replay: false });
    } catch (error) {
      try { database.exec('ROLLBACK'); } catch { /* retain original diagnostic */ }
      throw error;
    } finally { database.close(); }
  } catch (error) { throw safeError(error); }
}
