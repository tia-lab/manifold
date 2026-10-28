import { execFileSync } from 'node:child_process';
import { readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { requireThat } from '../../errors.ts';
import { CACHE_GIT_DIR, CACHE_PROFILES_DIR, cacheBytes } from '../cache.ts';
import { journalCacheRoots, readJournal } from './journal.ts';
import type { ProfileCommandResult } from './shared.ts';
import { readLock } from './state.ts';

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
