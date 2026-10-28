import { existsSync } from 'node:fs';
import { ManifoldError, requireThat } from '../../errors.ts';
import { Id } from '../../types/policy.ts';
import type { ProfileLock, ProfilePointer, ProfileSource } from '../index.ts';
import { profileCachePath, readCachedProfile, sha256Hex } from '../cache.ts';
import { selectedNames } from '../compose.ts';
import { expandProfile } from '../expand.ts';
import { clonePath, readClone } from './state.ts';
import type { CloneBody } from './state.ts';
import {
	compositionTarget, dbFor, cloneTarget, fetchSource, journal, lockEntry, newLock, parseProfile, rebind,
	targetOf, transaction, useEntry, useEntryTarget, useTarget, withProfile, withoutLock, withoutProfile,
} from './shared.ts';
import type { ProfileCommandContext, ProfileCommandResult } from './shared.ts';

function selectedRepairRefusal(name: string): ManifoldError {
	return new ManifoldError(
		'STORAGE_UNAVAILABLE',
		'Selected profile ' + name + ' has no healthy exact lock/cache entry; disable allow_multi_profile and run /manifold profile update ' + name + '.'
	)
}

export async function addCommand(
	root: string,
	pointer: ProfilePointer,
	lock: ProfileLock | null,
	name: string,
	source: ProfileSource,
	version: string,
	context: ProfileCommandContext
): Promise<ProfileCommandResult> {
	requireThat(
		Id.safeParse(name).success,
		'INVALID_REQUEST',
		'Invalid profile name.'
	)
	const selected = selectedNames(pointer)?.includes(name) ?? false
	const existing = pointer.profiles[name]
	requireThat(
		Object.keys(pointer.profiles).length < 32 || existing,
		'LIMIT',
		'Profile catalog is full (32).'
	)
	if (existing) {
		requireThat(
			existing.mode === 'use',
			'CONFLICT',
			'Profile ' + name + ' is a clone; use a new name.'
		)
		requireThat(
			existing.source.kind === source.kind &&
				existing.source.url === source.url &&
				existing.version === version,
			'CONFLICT',
			'Profile ' + name + ' already exists with different input.'
		)
		const entry = lock?.profiles[name]
		if (
			entry &&
			entry.source.kind === source.kind &&
			entry.source.url === source.url &&
			entry.version === version
		) {
			try {
				const bytes = readCachedProfile(root, entry.resolved.sha256)
				requireThat(
					bytes.length === entry.resolved.bytes,
					'STORAGE_UNAVAILABLE',
					'Cached profile size does not match its lock entry.'
				)
				return {
					ok: true,
					command: 'add',
					name,
					mode: 'use',
					changed: false,
					source,
					version,
					commit: entry.resolved.commit,
					sha256: entry.resolved.sha256,
					bytes: entry.resolved.bytes,
					cachePath: profileCachePath(root, entry.resolved.sha256)
				}
			} catch {
				if (selected) throw selectedRepairRefusal(name)
				/* repair a missing or mismatched cache below */
			}
		}
	}
	if (selected) throw selectedRepairRefusal(name)
	const fetched = await fetchSource(root, source, name, version, context)
	const expanded = expandProfile(
		parseProfile(fetched.bytes),
		pointer.projectId,
		root
	)
	const toLock = newLock(
		lock,
		name,
		lockEntry(source, version, {
			commit: fetched.commit,
			sha256: fetched.sha256,
			bytes: fetched.bytes.length
		})
	)
	const toPointer = withProfile(pointer, name, useEntry(source, version))
	const entry = journal(
		'add',
		'profile add: ' + name,
		pointer,
		lock,
		toPointer,
		toLock,
		'none',
		null,
		rebind(null, dbFor(root, pointer)),
		false
	)
	await transaction(root, entry, targetOf(expanded.manifest, expanded.teams, pointer.limits))
	return {
		ok: true,
		command: 'add',
		name,
		mode: 'use',
		changed: true,
		source,
		version,
		commit: fetched.commit,
		sha256: fetched.sha256,
		bytes: fetched.bytes.length,
		cachePath: profileCachePath(root, fetched.sha256)
	}
}

export async function updateCommand(
	root: string,
	pointer: ProfilePointer,
	lock: ProfileLock | null,
	name: string,
	versionInput: string | undefined,
	context: ProfileCommandContext
): Promise<ProfileCommandResult> {
	const selection = selectedNames(pointer)
	requireThat(
		!selection?.includes(name),
		'CONFLICT',
		'Cannot update a selected profile while composition is enabled; disable allow_multi_profile first.'
	)
	const { entry: existing, lockEntry: oldLock } = useEntryTarget(
		pointer,
		lock,
		name
	)
	const version = versionInput ?? existing.version
	const fetched = await fetchSource(
		root,
		existing.source,
		name,
		version,
		context
	)
	expandProfile(
		parseProfile(fetched.bytes),
		pointer.projectId,
		root
	)
	const database = dbFor(root, pointer)
	const changed = oldLock ? fetched.sha256 !== oldLock.resolved.sha256 : true
	const toLock = newLock(
		lock,
		name,
		lockEntry(existing.source, version, {
			commit: fetched.commit,
			sha256: fetched.sha256,
			bytes: fetched.bytes.length
		})
	)
	const toPointer = withProfile(
		pointer,
		name,
		useEntry(existing.source, version)
	)
	const affects = selection === null ? pointer.active === name : selection.includes(name)
	const effective = affects ? compositionTarget(root, toPointer, toLock) : null
	const entry = journal(
		'update',
		'profile update: ' + name + ' ' + version,
		pointer,
		lock,
		toPointer,
		toLock,
		'none',
		null,
		effective ? rebind(effective.target, database) : rebind(null, null),
		affects
	)
	await transaction(root, entry, effective?.target ?? null)
	return {
		ok: true,
		command: 'update',
		name,
		mode: 'use',
		changed,
		source: existing.source,
		version,
		commit: fetched.commit,
		sha256: fetched.sha256,
		bytes: fetched.bytes.length,
		cachePath: profileCachePath(root, fetched.sha256)
	}
}

export async function useCommand(
	root: string,
	pointer: ProfilePointer,
	lock: ProfileLock | null,
	name: string
): Promise<ProfileCommandResult> {
	requireThat(
		!pointer.allow_multi_profile,
		'CONFLICT',
		'Profile composition is enabled; disable allow_multi_profile before changing the primary profile.'
	)
	requireThat(
		pointer.active === null,
		'INVALID_REQUEST',
		'An active profile is already set; use switch ' + name + '.'
	)
	const target = useTarget(root, pointer, lock, name)
	const database = dbFor(root, pointer)
	const toPointer = { ...pointer, active: name }
	const entry = journal(
		'use',
		'profile use: ' + name,
		pointer,
		lock,
		toPointer,
		lock,
		'none',
		null,
		rebind(target.target, database),
		true
	)
	await transaction(root, entry, target.target)
	return {
		ok: true,
		command: 'use',
		name,
		active: name,
		policyDigest: target.target.policyDigest,
		blueprintDigest: target.target.blueprintDigest
	}
}

export async function switchCommand(
	root: string,
	pointer: ProfilePointer,
	lock: ProfileLock | null,
	name: string
): Promise<ProfileCommandResult> {
	requireThat(
		!pointer.allow_multi_profile,
		'CONFLICT',
		'Profile composition is enabled; disable allow_multi_profile before changing the primary profile.'
	)
	requireThat(
		pointer.active !== null,
		'INVALID_REQUEST',
		'No active profile; use use ' + name + '.'
	)
	const mode = pointer.profiles[name]?.mode
	requireThat(mode, 'INVALID_REQUEST', 'Unknown profile ' + name + '.')
	const target =
		mode === 'use'
			? useTarget(root, pointer, lock, name)
			: cloneTarget(root, pointer, name)
	const database = dbFor(root, pointer)
	const toPointer = { ...pointer, active: name }
	const entry = journal(
		'switch',
		'profile switch: ' + name,
		pointer,
		lock,
		toPointer,
		lock,
		'none',
		null,
		rebind(target.target, database),
		true
	)
	await transaction(root, entry, target.target)
	return {
		ok: true,
		command: 'switch',
		name,
		active: name,
		mode,
		policyDigest: target.target.policyDigest,
		blueprintDigest: target.target.blueprintDigest
	}
}

export async function cloneCommand(
	root: string,
	pointer: ProfilePointer,
	lock: ProfileLock | null,
	name: string
): Promise<ProfileCommandResult> {
	const selection = selectedNames(pointer)
	requireThat(
		!selection?.includes(name),
		'CONFLICT',
		'Cannot clone a selected profile while composition is enabled; disable allow_multi_profile first.'
	)
	requireThat(
		pointer.profiles[name]?.mode === 'use',
		'INVALID_REQUEST',
		'Profile ' + name + ' is not a use profile.'
	)
	const target = useTarget(root, pointer, lock, name)
	const path = clonePath(root, name)
	requireThat(
		!existsSync(path),
		'CONFLICT',
		'Clone ' + name + ' already exists.'
	)
	const database = dbFor(root, pointer)
	const active = pointer.active === name
	const toPointer = withProfile(pointer, name, { mode: 'clone' })
	const toLock = withoutLock(lock, name)
	const clone: CloneBody = {
		path: '.pi/manifold/profiles/' + name + '.json',
		sha256: target.sourceDigest
	}
	const entry = journal(
		'clone',
		'profile clone: ' + name,
		pointer,
		lock,
		toPointer,
		toLock,
		'created',
		clone,
		active ? rebind(target.target, database) : rebind(null, null),
		active
	)
	await transaction(root, entry, target.target)
	return {
		ok: true,
		command: 'clone',
		name,
		mode: 'clone',
		active: pointer.active,
		clonePath: clone.path,
		sha256: clone.sha256,
		bytes: target.bytes.length,
		cachePath: profileCachePath(root, target.sourceDigest)
	}
}

export async function removeCommand(
	root: string,
	pointer: ProfilePointer,
	lock: ProfileLock | null,
	name: string
): Promise<ProfileCommandResult> {
	requireThat(
		pointer.active !== name,
		'CONFLICT',
		'Cannot remove the active profile; switch first.'
	)
	const profile = pointer.profiles[name]
	requireThat(profile, 'INVALID_REQUEST', 'Unknown profile ' + name + '.')
	requireThat(
		!selectedNames(pointer)?.includes(name),
		'CONFLICT',
		'Cannot remove a selected profile; disable composition or remove it from active_profiles.'
	)
	requireThat(
		Object.keys(pointer.profiles).length > 1,
		'CONFLICT',
		'Cannot remove the last profile.'
	)
	const toPointer = withoutProfile(pointer, name)
	const toLock = withoutLock(lock, name)
	let clone: CloneBody | null = null
	if (profile.mode === 'clone') {
		const bytes = readClone(root, name)
		clone = {
			path: '.pi/manifold/profiles/' + name + '.json',
			sha256: sha256Hex(bytes)
		}
	}
	const entry = journal(
		'remove',
		'profile remove: ' + name,
		pointer,
		lock,
		toPointer,
		toLock,
		clone ? 'existing' : 'none',
		clone,
		rebind(null, null),
		false
	)
	await transaction(root, entry, null)
	return {
		ok: true,
		command: 'remove',
		name,
		removed: true,
		cloneArchived: Boolean(clone)
	}
}