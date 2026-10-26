import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { requireThat } from '../../errors.ts';
import { Id } from '../../types/policy.ts';
import type { ProfileLock, ProfilePointer } from '../index.ts';
import { CACHE_GIT_DIR, CACHE_PROFILES_DIR, cacheBytes } from '../cache.ts';
import { prepareLegacyMigration } from '../migrate.ts';
import { journalCacheRoots, readJournal } from './journal.ts';
import { journal, rebind, transaction } from './shared.ts';
import type { ProfileCommandResult } from './shared.ts';
import { forkPath, readDbMetadata, readLock } from './state.ts';
import type { ForkBody } from './state.ts';

export function migrateCommand(
	root: string,
	name: string,
	pointer: ProfilePointer | null,
	lock: ProfileLock | null
): Promise<ProfileCommandResult> {
	requireThat(
		Id.safeParse(name).success,
		'INVALID_REQUEST',
		'Invalid profile name.'
	)
	requireThat(
		!pointer || pointer.active === null,
		'CONFLICT',
		'Migration requires no active profile; run /manifold-profile status/recover first.'
	)
	requireThat(
		!pointer?.profiles[name],
		'CONFLICT',
		'Profile name ' + name + ' already exists.'
	)
	requireThat(
		!existsSync(forkPath(root, name)),
		'CONFLICT',
		'Clone profile ' + name + ' already exists.'
	)
	const prepared = prepareLegacyMigration(root)
	const toPointer: ProfilePointer = pointer
		? {
				...pointer,
				active: name,
				profiles: { ...pointer.profiles, [name]: { mode: 'fork' } }
			}
		: {
				format: 1,
				projectId: prepared.projectId,
				active: name,
				profiles: { [name]: { mode: 'fork' } }
			}
	const database = readDbMetadata(root)
	requireThat(
		!database || database.project === prepared.projectId,
		'STORAGE_UNAVAILABLE',
		'Database project differs from the legacy profile; preserve history.'
	)
	requireThat(
		!database || database.root === root,
		'STORAGE_UNAVAILABLE',
		'Database root differs from the canonical project root; preserve history.'
	)
	const target = prepared.target
	const fork: ForkBody = {
		path: '.pi/manifold/fork/' + name + '.json',
		sha256: prepared.profileSha256
	}
	const entry = journal(
		'migrate',
		'profile migrate: ' + name,
		pointer,
		lock,
		toPointer,
		lock,
		'created',
		fork,
		rebind(target, database),
		true
	)
	return transaction(root, entry, target).then(() => ({
		ok: true,
		command: 'migrate',
		name,
		projectId: prepared.projectId,
		sha256: prepared.profileSha256,
		bytes: prepared.profileBytes.length,
		policyDigest: target.policyDigest,
		blueprintDigest: target.blueprintDigest,
		cachePath: prepared.cachePath
	}))
}

function isEnoent(error: unknown): boolean {
	return Boolean(
		error &&
		typeof error === 'object' &&
		'code' in error &&
		error.code === 'ENOENT'
	)
}

export function gcCommand(root: string, args: string[]): ProfileCommandResult {
	requireThat(args.length === 0, 'INVALID_REQUEST', 'gc takes no arguments.')
	const roots = new Set<string>()
	const lock = readLock(root)
	for (const entry of Object.values(lock?.profiles ?? {})) roots.add(entry.resolved.sha256)
	const pending = readJournal(root)
	if (pending) for (const sha of journalCacheRoots(pending)) roots.add(sha)
	let removed = 0
	let bytesFreed = 0
	const profiles = join(root, CACHE_PROFILES_DIR)
	try {
		for (const entry of readdirSync(profiles, { withFileTypes: true })) {
			if (!entry.isFile() || !/^[0-9a-f]{64}\.json$/.test(entry.name)) continue
			const id = entry.name.slice(0, 64)
			if (roots.has(id)) continue
			const path = join(profiles, entry.name)
			bytesFreed += statSync(path).size
			unlinkSync(path)
			removed += 1
		}
	} catch (error) {
		if (!isEnoent(error)) throw error
	}
	const git = join(root, CACHE_GIT_DIR)
	try {
		for (const entry of readdirSync(git, { withFileTypes: true })) {
			if (!entry.isDirectory() || !entry.name.endsWith('.git')) continue
			try {
				execFileSync('git', ['--git-dir', join(git, entry.name), 'gc', '--prune=now', '--quiet'],
					{ timeout: 30_000, stdio: ['ignore', 'ignore', 'ignore'] })
			} catch { /* bounded best effort */ }
		}
	} catch (error) {
		if (!isEnoent(error)) throw error
	}
	return { ok: true, command: 'gc', removed, bytesFreed, cacheBytes: cacheBytes(root) }
}
