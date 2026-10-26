import { randomBytes } from 'node:crypto';
import {
  closeSync, fchmodSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { ManifoldError, requireThat } from '../errors.ts';
import { safePath } from '../policy.ts';

export const OPERATOR_LOCK_PATH = '.pi/manifold/operator.lock';
const LOCK_FILE_LIMIT = 8192;
const LockFileSchema = z.strictObject({
  pid: z.number().int().positive(),
  token: z.string().regex(/^[0-9a-f]{32}$/),
  command: z.string().min(1).max(128),
  startedAt: z.number().int().positive(),
});
type LockFile = z.infer<typeof LockFileSchema>;
export type OperatorLock = LockFile & { path: string };

export function operatorLockPath(root: string): string {
  return join(root, OPERATOR_LOCK_PATH);
}

// Linux exposes process start ticks in /proc/<pid>/stat. Calibrate USER_HZ from
// this process so a reused pid is distinguishable from the real holder.
const TICKS_PER_SECOND = (() => {
  try {
    const stat = readFileSync('/proc/self/stat', 'utf8');
    const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
    const uptime = Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]);
    const hz = Math.round(ticks / (uptime - process.uptime()));
    return Number.isFinite(hz) && hz > 0 ? hz : 100;
  } catch { return 100; }
})();

function code(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error ? String(error.code) : undefined;
}

function readLockFile(path: string): LockFile {
  const stat = lstatSync(path);
  requireThat(stat.isFile(), 'DENIED', 'Operator lock path must be a regular file.');
  requireThat(stat.size <= LOCK_FILE_LIMIT, 'CONFLICT',
    `Operator lock is too large; if no Manifold command is running, remove ${path} manually.`);
  try { return LockFileSchema.parse(JSON.parse(readFileSync(path, 'utf8'))); }
  catch {
    throw new ManifoldError('CONFLICT',
      `Operator lock is malformed; if no Manifold command is running, remove ${path} manually.`);
  }
}

function processStartMs(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const end = stat.lastIndexOf(')');
    if (end < 0) return null;
    const rawTicks = stat.slice(end + 2).split(' ')[19];
    if (!rawTicks) return null;
    const btime = /^btime\s+(\d+)$/m.exec(readFileSync('/proc/stat', 'utf8'));
    if (!btime) return null;
    return (Number(btime[1]) + Number(rawTicks) / TICKS_PER_SECOND) * 1000;
  } catch { return null; }
}

function lockState(lock: LockFile): 'live' | 'stale' | 'unknown' {
  try { process.kill(lock.pid, 0); }
  catch (error) { if (code(error) === 'ESRCH') return 'stale'; }
  const started = processStartMs(lock.pid);
  if (started === null) return 'unknown';
  return started <= lock.startedAt ? 'live' : 'stale';
}

function held(path: string, lock: LockFile, reason: string): ManifoldError {
  return new ManifoldError('CONFLICT',
    `Operator lock is held by pid ${lock.pid} for ${lock.command} (${reason}); ` +
    `if no Manifold command is running, remove ${path} manually.`);
}

function breakStale(path: string, observed: LockFile): void {
  const stalePath = `${path}.stale.${observed.token}.${randomBytes(8).toString('hex')}`;
  try { renameSync(path, stalePath); }
  catch {
    throw new ManifoldError('CONFLICT',
      `Operator lock changed while breaking a stale lock; if no Manifold command is running, remove ${path} manually.`);
  }
  let renamed: LockFile;
  try { renamed = readLockFile(stalePath); }
  catch {
    throw new ManifoldError('CONFLICT',
      `Stale operator lock could not be verified; if no Manifold command is running, remove ${stalePath} and ${path} manually.`);
  }
  if (renamed.token !== observed.token || renamed.startedAt !== observed.startedAt) {
    try { linkSync(stalePath, path); unlinkSync(stalePath); } catch { /* leave for manual removal */ }
    throw new ManifoldError('CONFLICT',
      `Operator lock changed during stale break; inspect ${path} and ${stalePath} manually.`);
  }
  try { unlinkSync(stalePath); }
  catch {
    throw new ManifoldError('CONFLICT',
      `Stale operator lock could not be removed; remove ${stalePath} manually.`);
  }
}

function writeLock(path: string, lock: LockFile): void {
  const fd = openSync(path, 'wx', 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeFileSync(fd, JSON.stringify(lock), 'utf8');
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    try { unlinkSync(path); } catch { /* already gone */ }
    throw error;
  }
  closeSync(fd);
}

export function readOperatorLock(root: string): OperatorLock | null {
  const path = safePath(root, OPERATOR_LOCK_PATH);
  try { return { ...readLockFile(path), path }; }
  catch (error) { if (code(error) === 'ENOENT') return null; throw error; }
}

export function acquireOperatorLock(root: string, command: string): OperatorLock {
  requireThat(command.length >= 1 && command.length <= 128, 'INVALID_REQUEST',
    'Operator lock command must be 1..128 characters.');
  const path = safePath(root, OPERATOR_LOCK_PATH);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const value: LockFile = {
    pid: process.pid, token: randomBytes(16).toString('hex'), command, startedAt: Date.now(),
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try { writeLock(path, value); return { ...value, path }; }
    catch (error) { if (code(error) !== 'EEXIST') throw error; }
    let observed: LockFile;
    try { observed = readLockFile(path); }
    catch (error) { if (code(error) === 'ENOENT') continue; throw error; }
    const state = lockState(observed);
    if (state !== 'stale') throw held(path, observed, state === 'live' ? 'holder is alive' : 'liveness cannot be proven');
    breakStale(path, observed);
  }
  throw new ManifoldError('CONFLICT',
    `Operator lock is busy; if no Manifold command is running, remove ${path} manually.`);
}

export function releaseOperatorLock(lock: OperatorLock): void {
  let current: LockFile;
  try { current = readLockFile(lock.path); }
  catch (error) { if (code(error) === 'ENOENT') return; throw error; }
  if (current.token !== lock.token) {
    throw new ManifoldError('CONFLICT',
      `Operator lock at ${lock.path} is owned by another process; refusing to remove it. ` +
      'Verify no Manifold command is running before manual removal.');
  }
  unlinkSync(lock.path);
}

export async function withOperatorLock<T>(root: string, command: string,
  action: (lock: OperatorLock) => T | Promise<T>): Promise<T> {
  const lock = acquireOperatorLock(root, command);
  let result: T;
  try { result = await action(lock); }
  catch (actionError) {
    try { releaseOperatorLock(lock); }
    catch (releaseError) {
      throw new AggregateError([actionError, releaseError],
        `Operator action failed and cleanup of ${lock.path} also failed. ` +
        'Verify no Manifold command is running before removing that lock file manually; ' +
        'never remove a lock owned by a live command.',
        { cause: actionError });
    }
    throw actionError;
  }
  releaseOperatorLock(lock);
  return result;
}
