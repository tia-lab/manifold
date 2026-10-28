import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ZodType } from 'zod';
import { ManifoldError, requireThat } from '../errors.ts';
import { digest, projectRoot } from '../policy.ts';
import { teamsBlueprintDigest } from '../teams-blueprint.ts';
import type { InlineProject } from '../types/profile.ts';
import type { Limits } from '../types/limits.ts';
import type { ErrorCode } from '../types/protocol.ts';
import { sha256Hex } from './cache.ts';
import { composeExpanded, compositionSourceDigest, selectedNames } from './compose.ts';
import { expandProfile } from './expand.ts';
import type {
  JsonValue, LoadedConfiguration, LoaderSchemas, LockEntry, ProfileLock, ProfilePointer, ProjectFile,
} from './index.ts';
import { readOptionalRegularFile } from './paths.ts';
import { assertSelectedLockConsistency, assertUseEntry, readSelected } from './selected.ts';

const POINTER_PATH = '.pi/manifold/project.json';
const LOCK_PATH = '.pi/manifold/lock.json';
const JOURNAL_PATH = '.pi/manifold/journal.json';
const POINTER_LIMIT = 64 * 1024;
const LOCK_LIMIT = 128 * 1024;
const JOURNAL_LIMIT = 512 * 1024;

function parseJson(bytes: Buffer, code: ErrorCode, label: string): JsonValue {
  try { return JSON.parse(bytes.toString('utf8')) as JsonValue; }
  catch { throw new ManifoldError(code, label + ' is not valid JSON.'); }
}

function parseSchema<T>(schema: ZodType<T>, value: JsonValue, code: ErrorCode, label: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const detail = parsed.error.issues.slice(0, 3)
      .map(issue => issue.path.map(String).join('.') + ': ' + issue.message).join('; ');
    throw new ManifoldError(code, label + (detail ? ': ' + detail : ''));
  }
  return parsed.data;
}

function readProject(root: string, schemas: LoaderSchemas): { value: ProjectFile; bytes: Buffer } | null {
  const bytes = readOptionalRegularFile(root, POINTER_PATH, POINTER_LIMIT);
  if (!bytes) return null;
  return {
    value: parseSchema(schemas.ProjectSchema, parseJson(bytes, 'INVALID_REQUEST', 'project.json'),
      'INVALID_REQUEST', 'Invalid project.json'),
    bytes,
  };
}

function readLock(root: string, schemas: LoaderSchemas): ProfileLock | null {
  let bytes: Buffer | null;
  try { bytes = readOptionalRegularFile(root, LOCK_PATH, LOCK_LIMIT); }
  catch (error) {
    if (error instanceof ManifoldError && error.code === 'INVALID_REQUEST') {
      throw new ManifoldError('STORAGE_UNAVAILABLE',
        'Profile lock is empty or too large; run /manifold profile update.');
    }
    throw error;
  }
  if (!bytes) return null;
  return parseSchema(schemas.ProfileLockSchema, parseJson(bytes, 'STORAGE_UNAVAILABLE', 'Profile lock'),
    'STORAGE_UNAVAILABLE', 'Invalid profile lock');
}

function readJournalState(root: string): { present: boolean; affectsActive: boolean } {
  let bytes: Buffer | null;
  try { bytes = readOptionalRegularFile(root, JOURNAL_PATH, JOURNAL_LIMIT); }
  catch (error) {
    if (error instanceof ManifoldError && error.code === 'INVALID_REQUEST') {
      throw new ManifoldError('STORAGE_UNAVAILABLE',
        'Profile journal is empty or too large; run /manifold profile recover.');
    }
    throw error;
  }
  if (!bytes) return { present: false, affectsActive: false };
  const value = parseJson(bytes, 'STORAGE_UNAVAILABLE', 'Profile journal');
  requireThat(value !== null && typeof value === 'object' && !Array.isArray(value),
    'STORAGE_UNAVAILABLE', 'Invalid profile journal.');
  const journal = value as Record<string, JsonValue>;
  requireThat(journal.format === 1 && typeof journal.affectsActive === 'boolean',
    'STORAGE_UNAVAILABLE', 'Invalid profile journal.');
  return { present: true, affectsActive: journal.affectsActive };
}

function assertLockConsistency(pointer: ProfilePointer, lock: ProfileLock | null,
  active: string, allowInactiveInconsistency: boolean, selected: string[] | null): void {
  if (selected !== null) {
    assertSelectedLockConsistency(pointer, lock, selected);
    return;
  }
  const lockProfiles = lock?.profiles ?? {};
  if (allowInactiveInconsistency) {
    const entry = Object.hasOwn(pointer.profiles, active) ? pointer.profiles[active] : undefined;
    requireThat(entry, 'STORAGE_UNAVAILABLE', 'Active profile ' + active + ' is missing from the pointer.');
    if (entry.mode === 'clone') {
      requireThat(!Object.hasOwn(lockProfiles, active), 'CONFLICT',
        'Active clone profile ' + active + ' must not have a lock entry.');
    } else {
      const lockEntry = Object.hasOwn(lockProfiles, active) ? lockProfiles[active] : undefined;
      assertUseEntry(active, entry, lockEntry);
    }
    return;
  }
  for (const [name, entry] of Object.entries(pointer.profiles)) {
    if (entry.mode === 'clone') {
      requireThat(!Object.hasOwn(lockProfiles, name), 'CONFLICT',
        'Clone profile ' + name + ' must not have a lock entry.');
    } else {
      const lockEntry = Object.hasOwn(lockProfiles, name) ? lockProfiles[name] : undefined;
      assertUseEntry(name, entry, lockEntry);
    }
  }
  for (const name of Object.keys(lockProfiles)) {
    const pointerEntry = Object.hasOwn(pointer.profiles, name) ? pointer.profiles[name] : undefined;
    requireThat(pointerEntry?.mode === 'use', 'STORAGE_UNAVAILABLE',
      'Lock entry has no matching use profile: ' + name + '.');
  }
}

function legacyFiles(root: string): string[] {
  return ['config.json', 'teams.json'].map(name => '.pi/manifold/' + name)
    .filter(path => existsSync(join(root, path)))}

function validateIssueConfig(config: ReturnType<typeof expandProfile>['manifest']['issue']): void {
	if (!config?.active) return;
	const path = config.path;
	requireThat(path, 'INVALID_REQUEST', 'An active issue block requires path.');
	requireThat(path.startsWith('/') && !/^[a-z]+:\/\//i.test(path) && !path.startsWith('git@'), 'INVALID_REQUEST',
		'Issue path must be an absolute local directory; clone a git repository with SSH and point path at the working tree.');
	requireThat(existsSync(path) && statSync(path).isDirectory(), 'STORAGE_UNAVAILABLE',
		'Issue path is not a directory: ' + path);
	try { accessSync(path, constants.W_OK); } catch {
		throw new ManifoldError('STORAGE_UNAVAILABLE', 'Issue path is not writable: ' + path);
	}
}

function configuration(root: string, expanded: ReturnType<typeof expandProfile>, sourceDigest: string,
  pointer: ProfilePointer | null, lockEntry: LockEntry | null, active: string | null,
  allowMultiProfile: boolean, activeProfiles: string[], limits: Limits): LoadedConfiguration {
  validateIssueConfig(expanded.manifest.issue);
  return {
    legacyFiles: legacyFiles(root),
    mode: pointer ? 'profile' : 'inline',
    manifest: expanded.manifest,
    teams: expanded.teams,
    policyDigest: digest(expanded.manifest),
    blueprintDigest: teamsBlueprintDigest(expanded.teams),
    limits,
    limitsDigest: digest(limits),
    sourceDigest,
    pointer,
    lockEntry,
    active,
    allowMultiProfile,
    activeProfiles,
  };
}

function loadProfile(root: string, pointer: ProfilePointer, schemas: LoaderSchemas,
  allowInactiveInconsistency: boolean): LoadedConfiguration {
  const active = pointer.active;
  if (active === null) {
    throw new ManifoldError('INVALID_REQUEST',
      'No active profile; run /manifold profile use NAME.');
  }
  const selected = selectedNames(pointer);
  const names = selected ?? [active];
  const lock = readLock(root, schemas);
  assertLockConsistency(pointer, lock, active, allowInactiveInconsistency, selected);
  const inputs = names.map(name => readSelected(root, pointer, lock, name, selected !== null));
  if (selected === null) {
    const only = inputs[0];
    return configuration(root, only.expanded, only.sourceDigest, pointer, only.lockEntry, active, false, names, pointer.limits);
  }
  const expanded = composeExpanded(inputs.map(input => ({
    name: input.name,
    sourceDigest: input.sourceDigest,
    manifest: input.expanded.manifest,
    teams: input.expanded.teams,
  })), root);
  return configuration(root, expanded, compositionSourceDigest(inputs), pointer,
    inputs[0].lockEntry, active, true, names, pointer.limits);
}

function loadInline(root: string, profile: InlineProject, bytes: Buffer): LoadedConfiguration {
  const expanded = expandProfile(profile, profile.projectId, root);
  return configuration(root, expanded, sha256Hex(bytes), null, null, null, false, [], profile.limits);
}

export function createLoader(schemas: LoaderSchemas): (rootInput: string) => LoadedConfiguration {
  return rootInput => {
    const root = projectRoot(rootInput);
    const journal = readJournalState(root);
    const project = readProject(root, schemas);
    const stale = legacyFiles(root);
    requireThat(project, 'STORAGE_UNAVAILABLE',
      '.pi/manifold/project.json is required; provide an inline profile or profile catalog, ' +
      'or run /manifold init to create a minimal project.' +
      (stale.length ? ' Legacy files present but not read: ' + stale.join(', ') + '.' : ''));
    if ('profiles' in project.value) {
      if (journal.present && (journal.affectsActive || project.value.allow_multi_profile)) {
        throw new ManifoldError('STORAGE_UNAVAILABLE',
          'Interrupted profile operation affects the active profile; run /manifold profile recover.');
      }
      return loadProfile(root, project.value, schemas, journal.present);
    }
    requireThat(!journal.present, 'STORAGE_UNAVAILABLE',
      'A profile journal exists; restore reference project.json and run /manifold profile recover.');
    return loadInline(root, project.value, project.bytes);
  };
}
