import { closeSync, fsyncSync, openSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { z } from 'zod';
import { ManifoldError, requireThat } from '../../errors.ts';
import { safePath } from '../../policy.ts';
import { ProfileLockSchema, PointerSchema } from '../index.ts';
import type { ProfileLock, ProfilePointer } from '../index.ts';
import { atomicWriteFile, ensurePrivateDirectory, readOptionalRegularFile } from '../paths.ts';
import {
  archiveClone, archivePointer, readDbMetadata, removeCreatedClone, removeFile,
  writeCloneFromCache, writeLock, writePointer, verifyClone,
} from './state.ts';
import type { CloneBody } from './state.ts';

export const JOURNAL_PATH = '.pi/manifold/journal.json';
export const JOURNAL_LIMIT = 512 * 1024;

export const JournalSchema = z.strictObject({
  format: z.literal(1),
  // 'migrate' stays recoverable for a journal written before legacy migrate removal.
  operation: z.enum(['add', 'update', 'use', 'switch', 'clone', 'remove', 'migrate']),
  phase: z.enum(['prepared', 'committed']),
  affectsActive: z.boolean(),
  reason: z.string().min(1).max(2048),
  token: z.string().regex(/^[0-9a-f]{32}$/),
  from: z.strictObject({ pointer: z.unknown().nullable(), lock: z.unknown().nullable() }),
  to: z.strictObject({ pointer: z.unknown().nullable(), lock: z.unknown().nullable() }),
  cloneAction: z.enum(['created', 'existing', 'none']),
  clone: z.strictObject({
    path: z.string().min(1).max(4096), sha256: z.string().regex(/^[0-9a-f]{64}$/),
  }).nullable(),
  rebind: z.strictObject({
    needed: z.boolean(), fromPolicy: z.string(), fromBlueprint: z.string(),
    toPolicy: z.string(), toBlueprint: z.string(),
  }),
  startedAt: z.number().int().nonnegative(),
}).refine(value => (value.cloneAction === 'none' ? value.clone === null : value.clone !== null),
  'Clone action and clone body must agree.');
export type Journal = z.infer<typeof JournalSchema>;

export function journalPath(root: string): string {
  return safePath(root, JOURNAL_PATH);
}

function pointerBody(value: unknown): ProfilePointer | null {
  if (value === null) return null;
  try { return PointerSchema.parse(value); }
  catch { throw new ManifoldError('STORAGE_UNAVAILABLE', 'Journal pointer body is invalid; run /manifold profile recover.'); }
}

function lockBody(value: unknown): ProfileLock | null {
  if (value === null) return null;
  try { return ProfileLockSchema.parse(value); }
  catch { throw new ManifoldError('STORAGE_UNAVAILABLE', 'Journal lock body is invalid; run /manifold profile recover.'); }
}

export function journalCacheRoots(journal: Journal): Set<string> {
  const roots = new Set<string>();
  for (const side of [journal.from, journal.to]) {
    for (const entry of Object.values(lockBody(side.lock)?.profiles ?? {})) roots.add(entry.resolved.sha256);
  }
  if (journal.clone) roots.add(journal.clone.sha256);
  return roots;
}

export function readJournal(root: string): Journal | null {
  let bytes: Buffer | null;
  try { bytes = readOptionalRegularFile(root, JOURNAL_PATH, JOURNAL_LIMIT); }
  catch (error) {
    if (error instanceof ManifoldError && error.code === 'INVALID_REQUEST') {
      throw new ManifoldError('STORAGE_UNAVAILABLE', 'Profile journal is empty or too large; run /manifold profile recover.');
    }
    throw error;
  }
  if (!bytes) return null;
  let value: unknown;
  try { value = JSON.parse(bytes.toString('utf8')); }
  catch { throw new ManifoldError('STORAGE_UNAVAILABLE', 'Profile journal is not valid JSON; run /manifold profile recover.'); }
  try { return JournalSchema.parse(value); }
  catch { throw new ManifoldError('STORAGE_UNAVAILABLE', 'Profile journal is malformed; run /manifold profile recover.'); }
}

function journalBytes(journal: Journal): Buffer {
  const bytes = Buffer.from(JSON.stringify(journal), 'utf8');
  requireThat(bytes.length > 0 && bytes.length <= JOURNAL_LIMIT, 'INVALID_REQUEST',
    'Profile journal exceeds its 512 KiB limit.');
  return bytes;
}

export function writeJournalExclusive(root: string, journal: Journal): void {
  const path = journalPath(root);
  ensurePrivateDirectory(dirname(path));
  const bytes = journalBytes(journal);
  const fd = openSync(path, 'wx', 0o600);
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    try { removeFile(path); } catch { /* preserve the original failure */ }
    throw error;
  }
  closeSync(fd);
}

export function writeJournal(root: string, journal: Journal): void {
  atomicWriteFile(journalPath(root), journalBytes(journal), { mode: 0o600 });
}

export function deleteJournal(root: string): void {
  removeFile(journalPath(root));
}

function cloneName(clone: CloneBody): string {
  const name = basename(clone.path, '.json');
  requireThat(/^[A-Za-z0-9_-]{1,64}$/.test(name), 'STORAGE_UNAVAILABLE',
    'Journal clone path is invalid; run /manifold profile recover.');
  return name;
}

export function applyForward(root: string, journal: Journal): void {
  if (journal.clone) {
    if (journal.cloneAction === 'created') writeCloneFromCache(root, journal.clone);
    else if (journal.cloneAction === 'existing') verifyClone(root, journal.clone);
    if (journal.operation === 'remove') {
      archiveClone(root, cloneName(journal.clone), journal.token);
    }
  }
  writePointer(root, pointerBody(journal.to.pointer));
  writeLock(root, lockBody(journal.to.lock));
}

export function applyRollback(root: string, journal: Journal): void {
  if (journal.clone) {
    if (journal.cloneAction === 'created') removeCreatedClone(root, journal.clone);
    else if (journal.cloneAction === 'existing') verifyClone(root, journal.clone);
  }
  const fromPointer = pointerBody(journal.from.pointer);
  if (journal.operation === 'migrate' && fromPointer?.active === null) {
    archivePointer(root, fromPointer, journal.token);
    writePointer(root, null);
  } else {
    writePointer(root, fromPointer);
  }
  writeLock(root, lockBody(journal.from.lock));
}

export function recoverJournal(root: string, journal: Journal): 'forward' | 'rollback' {
  const database = readDbMetadata(root);
  if (journal.rebind.needed && database) {
    if (database.policy === journal.rebind.toPolicy && database.blueprint === journal.rebind.toBlueprint) {
      applyForward(root, journal);
      return 'forward';
    }
    if (database.policy === journal.rebind.fromPolicy && database.blueprint === journal.rebind.fromBlueprint) {
      applyRollback(root, journal);
      return 'rollback';
    }
    throw new ManifoldError('STORAGE_UNAVAILABLE',
      'Database policy/blueprint matches neither journal side; preserve the journal and inspect history.');
  }
  if (journal.phase === 'committed') {
    applyForward(root, journal);
    return 'forward';
  }
  applyRollback(root, journal);
  return 'rollback';
}
