import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { StatementSync, SQLInputValue } from 'node:sqlite';
import { requireThat, safeError } from '../errors.ts';
import { safePath } from '../policy.ts';
import { SCHEMA, SCHEMA_VERSION } from './schema.ts';

export class Database {
  readonly db: DatabaseSync;
  private statements = new Map<string, StatementSync>();
  private closed = false;
  constructor(root: string, project: string, policy: string) {
    const path = safePath(root, '.pi/manifold/state/manifold.sqlite');
    for (const suffix of ['-wal', '-shm']) safePath(root, '.pi/manifold/state/manifold.sqlite' + suffix);
    const existed = existsSync(path);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path, { timeout: 5000 });
    try {
      if (existed) {
        const metadata = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='metadata'").get();
        requireThat(metadata, 'STORAGE_UNAVAILABLE', 'Unknown database; refusing reset/migration.');
        this.checkMetadata(root, project, policy);
      }
      const mode = this.db.prepare('PRAGMA journal_mode=WAL').get();
      requireThat(mode?.journal_mode === 'wal', 'STORAGE_UNAVAILABLE', 'SQLite WAL is required.');
      this.db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;');
      if (!existed) this.transaction(() => {
        this.db.exec(SCHEMA);
        this.run('INSERT INTO metadata VALUES(1,?,?,?,?)', SCHEMA_VERSION, project, root, policy);
      });
      this.checkMetadata(root, project, policy);
    } catch (error) { this.db.close(); throw safeError(error); }
  }
  private checkMetadata(root: string, project: string, policy: string): void {
    const row = this.db.prepare('SELECT * FROM metadata WHERE singleton=1').get();
    // Report observed-versus-expected so the operator can tell an old runtime from a foreign root.
    const mismatches = [
      row?.version === SCHEMA_VERSION ? '' : 'stored version ' + String(row?.version) + ' versus running ' + SCHEMA_VERSION,
      row?.project === project ? '' : 'stored project ' + String(row?.project) + ' versus running ' + project,
      row?.root === root ? '' : 'stored root ' + String(row?.root) + ' versus running ' + root,
    ].filter(Boolean);
    requireThat(mismatches.length === 0, 'STORAGE_UNAVAILABLE',
      'Incompatible database (' + mismatches.join('; ') + '); do not reset history.');
    requireThat(row!.policy === policy, 'STALE_POLICY', 'Stored policy differs; reconcile all attempts before policy changes.');
  }
  statement(sql: string): StatementSync {
    requireThat(!this.closed, 'STORAGE_UNAVAILABLE', 'Database is closed.');
    if (!this.statements.has(sql)) this.statements.set(sql, this.db.prepare(sql));
    return this.statements.get(sql)!;
  }
  run(sql: string, ...args: SQLInputValue[]) { return this.statement(sql).run(...args); }
  get(sql: string, ...args: SQLInputValue[]) { return this.statement(sql).get(...args); }
  all(sql: string, ...args: SQLInputValue[]) { return this.statement(sql).all(...args); }
  transaction<T>(work: () => T): T {
    let began = false;
    try {
      this.db.exec('BEGIN IMMEDIATE'); began = true;
      const value = work();
      this.db.exec('COMMIT'); began = false;
      return value;
    } catch (error) {
      if (began) { try { this.db.exec('ROLLBACK'); } catch { /* retain original diagnostic */ } }
      throw safeError(error);
    }
  }
  close(): void {
    if (!this.closed) { this.db.close(); this.statements.clear(); this.closed = true; }
  }
}
