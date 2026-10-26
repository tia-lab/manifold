import { existsSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ManifoldError, requireThat } from '../../errors.ts'
import { safePath } from '../../policy.ts'
import { Id } from '../../types/policy.ts'
import { PROFILE_LIMIT_BYTES, readCachedProfile, sha256Hex } from '../cache.ts'
import { PointerSchema, ProfileLockSchema } from '../index.ts'
import type { ProfileLock, ProfilePointer } from '../index.ts'
import {
	atomicWriteFile,
	ensurePrivateDirectory,
	readOptionalRegularFile,
	readRegularFile
} from '../paths.ts'

export const POINTER_PATH = '.pi/manifold/project.json'
export const LOCK_PATH = '.pi/manifold/lock.json'
export const FORK_DIR = '.pi/manifold/fork'
export const DB_PATH = '.pi/manifold/state/manifold.sqlite'
export const POINTER_LIMIT = 64 * 1024
export const LOCK_LIMIT = 128 * 1024
export const ROLLBACK_DIR = '.pi/manifold/cache/rollback'

export interface ForkBody {
	path: string
	sha256: string
}
export interface DbMetadata {
	project: string
	root: string
	policy: string
	blueprint: string
	version: number
}

export function readPointer(root: string): ProfilePointer | null {
	const bytes = readOptionalRegularFile(root, POINTER_PATH, POINTER_LIMIT)
	if (!bytes) return null
	let value: unknown
	try {
		value = JSON.parse(bytes.toString('utf8'))
	} catch {
		throw new ManifoldError(
			'INVALID_REQUEST',
			'Profile pointer is not valid JSON.'
		)
	}
	try {
		return PointerSchema.parse(value)
	} catch (error) {
		if (error instanceof ManifoldError) throw error
		throw new ManifoldError('INVALID_REQUEST', 'Invalid profile pointer.')
	}
}

export function readLock(root: string): ProfileLock | null {
	let bytes: Buffer | null
	try {
		bytes = readOptionalRegularFile(root, LOCK_PATH, LOCK_LIMIT)
	} catch (error) {
		if (error instanceof ManifoldError && error.code === 'INVALID_REQUEST') {
			throw new ManifoldError(
				'STORAGE_UNAVAILABLE',
				'Profile lock is empty or too large; run /manifold-profile update.'
			)
		}
		throw error
	}
	if (!bytes) return null
	let value: unknown
	try {
		value = JSON.parse(bytes.toString('utf8'))
	} catch {
		throw new ManifoldError(
			'STORAGE_UNAVAILABLE',
			'Profile lock is not valid JSON; run /manifold-profile update.'
		)
	}
	try {
		return ProfileLockSchema.parse(value)
	} catch (error) {
		if (error instanceof ManifoldError && error.code === 'INVALID_REQUEST')
			throw error
		throw new ManifoldError(
			'STORAGE_UNAVAILABLE',
			'Invalid profile lock; run /manifold-profile update.'
		)
	}
}

export function writePointer(
	root: string,
	pointer: ProfilePointer | null
): void {
	const path = safePath(root, POINTER_PATH)
	if (!pointer) {
		try {
			unlinkSync(path)
		} catch (error) {
			if ((error as { code?: string }).code !== 'ENOENT') throw error
		}
		return
	}
	const validated = PointerSchema.parse(pointer)
	const bytes = Buffer.from(JSON.stringify(validated), 'utf8')
	requireThat(
		bytes.length > 0 && bytes.length <= POINTER_LIMIT,
		'INVALID_REQUEST',
		'Profile pointer must be 1..64 KiB.'
	)
	atomicWriteFile(path, bytes, { mode: 0o600 })
}

export function writeLock(root: string, lock: ProfileLock | null): void {
	const path = safePath(root, LOCK_PATH)
	if (!lock) {
		try {
			unlinkSync(path)
		} catch (error) {
			if ((error as { code?: string }).code !== 'ENOENT') throw error
		}
		return
	}
	const validated = ProfileLockSchema.parse(lock)
	const bytes = Buffer.from(JSON.stringify(validated), 'utf8')
	requireThat(
		bytes.length > 0 && bytes.length <= LOCK_LIMIT,
		'INVALID_REQUEST',
		'Profile lock must be 1..128 KiB.'
	)
	atomicWriteFile(path, bytes, { mode: 0o600 })
}

export function forkPath(root: string, name: string): string {
	requireThat(
		Id.safeParse(name).success,
		'INVALID_REQUEST',
		'Invalid profile name.'
	)
	return safePath(root, FORK_DIR + '/' + name + '.json')
}

export function readFork(root: string, name: string): Buffer {
	return readRegularFile(
		root,
		FORK_DIR + '/' + name + '.json',
		PROFILE_LIMIT_BYTES
	)
}

export function writeForkFromCache(root: string, fork: ForkBody): void {
	const path = safePath(root, fork.path)
	if (existsSync(path)) {
		const existing = readRegularFile(root, fork.path, PROFILE_LIMIT_BYTES)
		requireThat(
			sha256Hex(existing) === fork.sha256,
			'CONFLICT',
			'Fork target already exists with different bytes; refusing to overwrite it.'
		)
		return
	}
	const bytes = readCachedProfile(root, fork.sha256)
	ensurePrivateDirectory(dirname(path))
	atomicWriteFile(path, bytes, {
		mode: 0o600,
		validate: (temp) =>
			requireThat(
				sha256Hex(temp) === fork.sha256,
				'STORAGE_UNAVAILABLE',
				'Fork bytes changed before commit; the existing file was preserved.'
			)
	})
}

export function verifyFork(root: string, fork: ForkBody): void {
	const bytes = readRegularFile(root, fork.path, PROFILE_LIMIT_BYTES)
	requireThat(
		sha256Hex(bytes) === fork.sha256,
		'STORAGE_UNAVAILABLE',
		'Clone profile does not match its journal checksum; preserve it and run recover.'
	)
}

export function removeCreatedFork(root: string, fork: ForkBody): void {
	const path = safePath(root, fork.path)
	if (!existsSync(path)) return
	const bytes = readRegularFile(root, fork.path, PROFILE_LIMIT_BYTES)
	requireThat(
		sha256Hex(bytes) === fork.sha256,
		'STORAGE_UNAVAILABLE',
		'A different fork file appeared at the journal path; refusing to delete it.'
	)
	unlinkSync(path)
}

export function archiveFork(root: string, name: string, token: string): string {
	const bytes = readFork(root, name)
	const relative = ROLLBACK_DIR + '/fork/' + name + '.json.' + token
	const path = safePath(root, relative)
	ensurePrivateDirectory(dirname(path))
	atomicWriteFile(path, bytes, { mode: 0o600 })
	return relative
}

export function archivePointer(
	root: string,
	pointer: ProfilePointer,
	token: string
): string {
	const relative = ROLLBACK_DIR + '/project.json.' + token
	const path = safePath(root, relative)
	ensurePrivateDirectory(dirname(path))
	atomicWriteFile(path, Buffer.from(JSON.stringify(pointer), 'utf8'), {
		mode: 0o600
	})
	return relative
}

export function readDbMetadata(root: string): DbMetadata | null {
	const path = safePath(root, DB_PATH)
	if (!existsSync(path)) return null
	let database: DatabaseSync | undefined
	try {
		database = new DatabaseSync(path, { readOnly: true, timeout: 5000 })
		const row = database
			.prepare('SELECT * FROM metadata WHERE singleton=1')
			.get() as
			| {
					version?: number
					project?: string
					root?: string
					policy?: string
					blueprint?: string
			  }
			| undefined
		requireThat(
			row,
			'STORAGE_UNAVAILABLE',
			'Database metadata is missing; preserve history.'
		)
		requireThat(
			typeof row.project === 'string' &&
				typeof row.root === 'string' &&
				typeof row.policy === 'string',
			'STORAGE_UNAVAILABLE',
			'Database metadata is incomplete; preserve history.'
		)
		return {
			version: Number(row.version),
			project: row.project,
			root: row.root,
			policy: row.policy,
			blueprint: typeof row.blueprint === 'string' ? row.blueprint : ''
		}
	} catch (error) {
		if (error instanceof ManifoldError) throw error
		throw new ManifoldError(
			'STORAGE_UNAVAILABLE',
			'Database metadata could not be read; preserve history.'
		)
	} finally {
		database?.close()
	}
}

export function removeFile(path: string): void {
	if (existsSync(path)) unlinkSync(path)
}
