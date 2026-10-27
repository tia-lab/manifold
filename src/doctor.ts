import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadActiveConfiguration } from './loader/index.ts';
import { connectionOptions } from './transport.ts';
import { safeError } from './errors.ts';

export interface DoctorReport {
  root: string;
  config: {
    mode: 'inline' | 'profile';
    policyDigest: string;
    blueprintDigest: string;
    limitsDigest: string;
  } | { error: { code: string; message: string } };
  legacyFiles: string[];
  database: {
    present: boolean;
    version?: number;
    stored?: { policy: string; blueprint: string; limits: string };
    matches?: { policy: boolean; blueprint: boolean; limits: boolean };
  };
  broker: 'set' | 'missing' | 'invalid' | 'unknown';
  session: unknown;
}

// Read-only diagnostics in two phases: phase 1 never opens a Store (so it works exactly on
// the roots that refuse activation), phase 2 reports the active session the caller passes in.
export function doctorReport(root: string, session?: unknown): DoctorReport {
  const legacyFiles = ['.pi/manifold/config.json', '.pi/manifold/teams.json']
    .filter(path => existsSync(join(root, path)));
  let config: DoctorReport['config'];
  let loaded: ReturnType<typeof loadActiveConfiguration> | undefined;
  try {
    loaded = loadActiveConfiguration(root);
    config = { mode: loaded.mode, policyDigest: loaded.policyDigest,
      blueprintDigest: loaded.blueprintDigest, limitsDigest: loaded.limitsDigest };
  } catch (error) {
    const safe = safeError(error);
    config = { error: { code: safe.code, message: safe.message } };
  }
  let broker: DoctorReport['broker'] = 'unknown';
  if (loaded) {
    try { connectionOptions(loaded.manifest.connection); broker = 'set'; } catch (error) {
      const message = String((error as Error)?.message ?? error);
      broker = /server reference/i.test(message) ? 'missing' : 'invalid';
    }
  }
  const database: DoctorReport['database'] = { present: false };
  const path = join(root, '.pi/manifold/state/manifold.sqlite');
  if (existsSync(path)) {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const row = db.prepare('SELECT version,policy,blueprint,limits FROM metadata WHERE singleton=1').get() as
        { version?: number; policy?: string; blueprint?: string; limits?: string } | undefined;
      if (row) {
        database.present = true;
        database.version = Number(row.version);
        database.stored = { policy: String(row.policy ?? ''), blueprint: String(row.blueprint ?? ''),
          limits: String(row.limits ?? '') };
        if (loaded) database.matches = {
          policy: database.stored.policy === loaded.policyDigest,
          blueprint: database.stored.blueprint === loaded.blueprintDigest,
          limits: database.stored.limits === loaded.limitsDigest,
        };
      }
    } finally { db.close(); }
  }
  return { root, config, legacyFiles, database, broker, session: session ?? null };
}
