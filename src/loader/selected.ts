import { ManifoldError, requireThat } from '../errors.ts'
import { PROFILE_LIMIT_BYTES, readCachedProfile, sha256Hex } from './cache.ts'
import { assertCompositionSafeProfile } from './compose.ts'
import { expandProfile } from './expand.ts'
import type { LockEntry, ProfileLock, ProfilePointer } from './index.ts'
import { readOptionalRegularFile } from './paths.ts'
import { validateProfile } from './schema.ts'

export interface SelectedInput {
	name: string
	sourceDigest: string
	expanded: ReturnType<typeof expandProfile>
	lockEntry: LockEntry | null
}

type ProfileJson = Record<string, unknown>

function parseJson(bytes: Buffer): ProfileJson {
	let value: unknown
	try {
		value = JSON.parse(bytes.toString('utf8'))
	} catch {
		throw new ManifoldError('INVALID_REQUEST', 'Compact profile is not valid JSON.')
	}
	requireThat(value !== null && typeof value === 'object' && !Array.isArray(value),
		'INVALID_REQUEST', 'Compact profile must be a JSON object.')
	return value as ProfileJson
}

function readCloneProfile(root: string, name: string): Buffer {
	const bytes = readOptionalRegularFile(root, '.pi/manifold/profiles/' + name + '.json',
		PROFILE_LIMIT_BYTES)
	requireThat(bytes, 'STORAGE_UNAVAILABLE',
		'Clone profile is missing; restore it or switch profiles.')
	return bytes
}

export function assertUseEntry(name: string,
	entry: Extract<ProfilePointer['profiles'][string], { mode: 'use' }>,
	lockEntry: LockEntry | undefined): void {
	requireThat(lockEntry, 'STORAGE_UNAVAILABLE',
		'Profile lock entry is missing for ' + name + '; run /manifold profile update ' + name + '.')
	requireThat(lockEntry.source.kind === entry.source.kind &&
		lockEntry.source.url === entry.source.url && lockEntry.version === entry.version,
		'STORAGE_UNAVAILABLE',
		'Profile pointer and lock disagree for ' + name + '; run /manifold profile update ' + name + '.')
	requireThat(entry.source.kind === 'git'
		? lockEntry.resolved.commit !== null : lockEntry.resolved.commit === null,
		'STORAGE_UNAVAILABLE', 'Profile lock commit does not match source kind for ' + name + '.')
}

export function assertSelectedLockConsistency(pointer: ProfilePointer, lock: ProfileLock | null,
	names: string[]): void {
	const lockProfiles = lock?.profiles ?? {}
	for (const name of names) {
		const entry = Object.hasOwn(pointer.profiles, name) ? pointer.profiles[name] : undefined
		requireThat(entry, 'INVALID_REQUEST', 'Selected profile ' + name + ' is missing from the pointer.')
		if (entry.mode === 'clone') {
			requireThat(!Object.hasOwn(lockProfiles, name), 'CONFLICT',
				'Selected clone profile ' + name + ' must not have a lock entry.')
		} else {
			const lockEntry = Object.hasOwn(lockProfiles, name) ? lockProfiles[name] : undefined
			assertUseEntry(name, entry, lockEntry)
		}
	}
}

export function readSelected(root: string, pointer: ProfilePointer, lock: ProfileLock | null,
	name: string, rejectReserved: boolean): SelectedInput {
	const entry = Object.hasOwn(pointer.profiles, name) ? pointer.profiles[name] : undefined
	requireThat(entry, 'STORAGE_UNAVAILABLE', 'Selected profile ' + name + ' is missing from the pointer.')
	if (entry.mode === 'clone') {
		const bytes = readCloneProfile(root, name)
		const raw = parseJson(bytes)
		if (rejectReserved) assertCompositionSafeProfile(raw, name)
		const profile = validateProfile(raw)
		return {
			name,
			sourceDigest: sha256Hex(bytes),
			expanded: expandProfile(profile, pointer.projectId, root),
			lockEntry: null,
		}
	}
	const lockEntry = lock && Object.hasOwn(lock.profiles, name) ? lock.profiles[name] : undefined
	requireThat(lockEntry, 'STORAGE_UNAVAILABLE',
		'Profile lock entry is missing for ' + name + '; run /manifold profile update ' + name + '.')
	const bytes = readCachedProfile(root, lockEntry.resolved.sha256)
	requireThat(bytes.length === lockEntry.resolved.bytes, 'STORAGE_UNAVAILABLE',
		'Profile cache size mismatch; run /manifold profile update.')
	const raw = parseJson(bytes)
	if (rejectReserved) assertCompositionSafeProfile(raw, name)
	const profile = validateProfile(raw)
	return {
		name,
		sourceDigest: lockEntry.resolved.sha256,
		expanded: expandProfile(profile, pointer.projectId, root),
		lockEntry,
	}
}
