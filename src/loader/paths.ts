import { randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import type { Stats } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { ManifoldError, requireThat } from '../errors.ts';
import { safePath } from '../policy.ts';

export interface AtomicWriteOptions {
  /** Final file mode; the exclusive temp file is created with the same mode. */
  mode?: number;
  /** Directory for the exclusive temp file; it must share the target filesystem. */
  tempDir?: string;
  /** Validate the fsynced temp bytes before the atomic rename. */
  validate?: (bytes: Buffer) => void;
}

export interface TrackedModeWarning {
  path: string;
  mode: number;
}

function code(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error ? String(error.code) : undefined;
}

function storage(message: string): ManifoldError {
  return new ManifoldError('STORAGE_UNAVAILABLE', message);
}

function checkLimit(maxBytes: number): void {
  requireThat(Number.isSafeInteger(maxBytes) && maxBytes > 0, 'INVALID_REQUEST',
    'File size limit must be a positive integer.');
}

function inspect(root: string, path: string): { target: string; stat: Stats | undefined } {
  let target: string;
  try { target = safePath(root, path); }
  catch (error) {
    if (error instanceof ManifoldError) throw error;
    throw storage('File path could not be inspected: ' + path + '.');
  }
  let stat: Stats | undefined;
  try { stat = lstatSync(target, { throwIfNoEntry: false }); }
  catch { throw storage('File path could not be inspected: ' + path + '.'); }
  return { target, stat };
}

/** Read a non-empty regular file, returning null only when it is missing. */
export function readOptionalRegularFile(root: string, path: string, maxBytes: number): Buffer | null {
  checkLimit(maxBytes);
  const { target, stat } = inspect(root, path);
  if (!stat) return null;
  requireThat(!stat.isSymbolicLink(), 'DENIED', 'Path must not be a symlink: ' + path + '.');
  requireThat(stat.isFile(), 'DENIED', 'Path must be a regular file: ' + path + '.');
  requireThat(stat.size > 0 && stat.size <= maxBytes, 'INVALID_REQUEST',
    'File must be 1..' + maxBytes + ' bytes: ' + path + '.');
  let bytes: Buffer;
  try { bytes = readFileSync(target); }
  catch { throw storage('File could not be read: ' + path + '.'); }
  requireThat(bytes.length > 0 && bytes.length <= maxBytes, 'INVALID_REQUEST',
    'File must be 1..' + maxBytes + ' bytes: ' + path + '.');
  return bytes;
}

/** Read a required non-empty regular file; a missing file is STORAGE_UNAVAILABLE. */
export function readRegularFile(root: string, path: string, maxBytes: number): Buffer {
  const bytes = readOptionalRegularFile(root, path, maxBytes);
  if (bytes === null) throw storage('Required file is missing: ' + path + '.');
  return bytes;
}

/** Create a runtime directory or tighten an existing one to mode 0700. */
export function ensurePrivateDirectory(path: string): void {
  let stat: Stats | undefined;
  try { stat = lstatSync(path, { throwIfNoEntry: false }); }
  catch { throw storage('Runtime directory could not be inspected: ' + path + '.'); }
  if (!stat) {
    try { mkdirSync(path, { recursive: true, mode: 0o700 }); }
    catch { throw storage('Runtime directory could not be created: ' + path + '.'); }
    try { stat = lstatSync(path); }
    catch { throw storage('Runtime directory could not be inspected: ' + path + '.'); }
  }
  const current = stat;
  requireThat(!current.isSymbolicLink() && current.isDirectory(), 'DENIED',
    'Runtime path must be a directory, not a symlink: ' + path + '.');
  try { chmodSync(path, 0o700); }
  catch { throw storage('Runtime directory mode could not be set: ' + path + '.'); }
}

/** Return a warning when a tracked file is group/other accessible. */
export function trackedModeWarning(path: string): TrackedModeWarning | null {
  let stat: Stats | undefined;
  try { stat = lstatSync(path, { throwIfNoEntry: false }); }
  catch { throw storage('Tracked file mode could not be inspected: ' + path + '.'); }
  if (!stat || !stat.isFile() || stat.isSymbolicLink()) return null;
  const mode = stat.mode & 0o777;
  return (mode & 0o077) !== 0 ? { path, mode } : null;
}

/** Write bytes through an exclusive fsynced temp file, then atomically rename. */
export function atomicWriteFile(path: string, bytes: Uint8Array, options: AtomicWriteOptions = {}): void {
  const mode = options.mode ?? 0o600;
  requireThat(Number.isInteger(mode) && mode >= 0 && mode <= 0o777, 'INVALID_REQUEST',
    'Atomic write mode must be a permission mode.');
  const tempDir = options.tempDir ?? dirname(path);
  let temp: string | undefined;
  let fd: number | undefined;
  try {
    for (let attempt = 0; attempt < 3 && temp === undefined; attempt += 1) {
      const candidate = join(tempDir, '.' + basename(path) + '.tmp.' + randomBytes(8).toString('hex'));
      try { fd = openSync(candidate, 'wx', mode); temp = candidate; }
      catch (error) { if (code(error) !== 'EEXIST') throw error; }
    }
    if (temp === undefined || fd === undefined) {
      throw storage('Could not create an exclusive temporary file.');
    }
    const tempPath = temp;
    fchmodSync(fd, mode);
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    if (options.validate) options.validate(readFileSync(tempPath));
    renameSync(tempPath, path);
    temp = undefined;
  } catch (error) {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* already closed */ } }
    if (temp !== undefined) { try { unlinkSync(temp); } catch { /* already gone */ } }
    if (error instanceof ManifoldError) throw error;
    throw storage('Atomic file write failed; the existing target was preserved.');
  }
}
