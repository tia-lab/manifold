import { createHash } from 'node:crypto'
import { lstatSync, readdirSync } from 'node:fs'
import type { Dirent, Stats } from 'node:fs'
import { join } from 'node:path'
import { ManifoldError, requireThat } from '../errors.ts'
import { safePath } from '../policy.ts'
import {
	atomicWriteFile,
	ensurePrivateDirectory,
	readOptionalRegularFile,
	readRegularFile
} from './paths.ts'

export const PROFILE_LIMIT_BYTES = 131072
export const CACHE_SOFT_LIMIT_BYTES = 64 * 1024 * 1024
export const CACHE_DIR = '.pi/manifold/cache'
export const CACHE_PROFILES_DIR = '.pi/manifold/cache/profiles'
export const CACHE_TMP_DIR = '.pi/manifold/cache/tmp'
export const CACHE_GIT_DIR = '.pi/manifold/cache/git'

const CACHE_ID = /^[0-9a-f]{64}$/

/** SHA-256 of the exact cached bytes, lowercase hex. */
export function sha256Hex(bytes: Uint8Array): string {
	return createHash('sha256').update(bytes).digest('hex')
}

function cacheId(id: string): string {
	requireThat(
		CACHE_ID.test(id),
		'INVALID_REQUEST',
		'Cache id must be a lowercase SHA-256 hex digest.'
	)
	return id
}

function relativeProfilePath(id: string): string {
	return CACHE_PROFILES_DIR + '/' + id + '.json'
}

export function profileCachePath(root: string, id: string): string {
	return safePath(root, relativeProfilePath(cacheId(id)))
}

/** Bare git cache directory derived only from the SHA-256 of the source URL. */
export function gitCacheDir(root: string, url: string): string {
	requireThat(url.length > 0, 'INVALID_REQUEST', 'Source URL must not be empty.')
	return safePath(
		root,
		CACHE_GIT_DIR + '/' + sha256Hex(Buffer.from(url, 'utf8')) + '.git'
	)
}

export function ensureCacheDirectories(root: string): void {
	ensurePrivateDirectory(safePath(root, CACHE_PROFILES_DIR))
	ensurePrivateDirectory(safePath(root, CACHE_TMP_DIR))
	ensurePrivateDirectory(safePath(root, CACHE_GIT_DIR))
}

function parseProfileBody(bytes: Uint8Array): void {
	let parsed: unknown
	try {
		parsed = JSON.parse(Buffer.from(bytes).toString('utf8'))
	} catch {
		throw new ManifoldError('INVALID_REQUEST', 'Profile body is not valid JSON.')
	}
	requireThat(
		parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed),
		'INVALID_REQUEST',
		'Profile body must be a JSON object.'
	)
}

export interface WriteCachedProfileOptions {
	/** Validate the exact bytes before returning on a hit or renaming a new blob. */
	validate?: (bytes: Buffer) => void
}

function validateCachedBytes(
	bytes: Buffer,
	id: string,
	expectedLength: number,
	validate?: (bytes: Buffer) => void
): void {
	requireThat(
		bytes.byteLength === expectedLength && sha256Hex(bytes) === id,
		'STORAGE_UNAVAILABLE',
		'Cached profile bytes do not match their content address.'
	)
	if (!validate) return
	try {
		validate(bytes)
	} catch (error) {
		if (error instanceof ManifoldError) throw error
		throw new ManifoldError(
			'STORAGE_UNAVAILABLE',
			'Cached profile failed validation.'
		)
	}
}

export function writeCachedProfile(
	root: string,
	bytes: Uint8Array,
	options: WriteCachedProfileOptions = {}
): string {
	requireThat(
		bytes.byteLength > 0 && bytes.byteLength <= PROFILE_LIMIT_BYTES,
		'INVALID_REQUEST',
		'Profile must be 1..' + PROFILE_LIMIT_BYTES + ' bytes.'
	)
	parseProfileBody(bytes)
	const id = sha256Hex(bytes)
	ensureCacheDirectories(root)
	let existing: Buffer | null
	try {
		existing = readOptionalRegularFile(
			root,
			relativeProfilePath(id),
			PROFILE_LIMIT_BYTES
		)
	} catch (error) {
		if (error instanceof ManifoldError && error.code === 'DENIED') throw error
		throw new ManifoldError(
			'STORAGE_UNAVAILABLE',
			'Cached profile is unreadable; remove it and fetch again.'
		)
	}
	if (existing) {
		validateCachedBytes(existing, id, bytes.byteLength, options.validate)
		return id
	}
	// Soft cap: concurrent callers can race above it; task 8 enforces under the operator lock.
	requireCacheCapacity(root, bytes.byteLength)
	atomicWriteFile(profileCachePath(root, id), bytes, {
		mode: 0o600,
		tempDir: safePath(root, CACHE_TMP_DIR),
		validate: (temp) =>
			validateCachedBytes(temp, id, bytes.byteLength, options.validate)
	})
	return id
}

export function readCachedProfile(root: string, id: string): Buffer {
	const validId = cacheId(id)
	let bytes: Buffer
	try {
		bytes = readRegularFile(
			root,
			relativeProfilePath(validId),
			PROFILE_LIMIT_BYTES
		)
	} catch (error) {
		if (error instanceof ManifoldError && error.code !== 'INVALID_REQUEST')
			throw error
		throw new ManifoldError(
			'STORAGE_UNAVAILABLE',
			'Cached profile is unreadable; fetch it again.'
		)
	}
	requireThat(
		sha256Hex(bytes) === id,
		'STORAGE_UNAVAILABLE',
		'Cached profile does not match its content address; fetch it again.'
	)
	return bytes
}

function directoryBytes(dir: string): number {
	let entries: Dirent[]
	try {
		entries = readdirSync(dir, { withFileTypes: true })
	} catch {
		throw new ManifoldError(
			'STORAGE_UNAVAILABLE',
			'Profile cache could not be inspected.'
		)
	}
	let total = 0
	for (const entry of entries) {
		const path = join(dir, entry.name)
		let stat: Stats | undefined
		try {
			stat = lstatSync(path, { throwIfNoEntry: false })
		} catch {
			throw new ManifoldError(
				'STORAGE_UNAVAILABLE',
				'Profile cache could not be inspected.'
			)
		}
		if (!stat) continue
		requireThat(
			!stat.isSymbolicLink(),
			'DENIED',
			'Profile cache must not contain symlinks.'
		)
		if (stat.isDirectory()) total += directoryBytes(path)
		else if (stat.isFile()) total += stat.size
		else
			throw new ManifoldError(
				'DENIED',
				'Profile cache must contain only files and directories.'
			)
	}
	return total
}

export function cacheBytes(root: string): number {
	const cache = safePath(root, CACHE_DIR)
	let stat: Stats | undefined
	try {
		stat = lstatSync(cache, { throwIfNoEntry: false })
	} catch {
		throw new ManifoldError(
			'STORAGE_UNAVAILABLE',
			'Profile cache could not be inspected.'
		)
	}
	if (!stat) return 0
	requireThat(
		!stat.isSymbolicLink() && stat.isDirectory(),
		'DENIED',
		'Profile cache path must be a directory.'
	)
	return directoryBytes(cache)
}

export function requireCacheCapacity(
	root: string,
	additionalBytes: number = 0
): void {
	requireThat(
		Number.isSafeInteger(additionalBytes) && additionalBytes >= 0,
		'INVALID_REQUEST',
		'Additional cache bytes must be a non-negative integer.'
	)
	const total = cacheBytes(root)
	requireThat(
		additionalBytes <= CACHE_SOFT_LIMIT_BYTES - total,
		'LIMIT',
		'Profile cache would exceed its 64 MiB soft limit; run /manifold-profile gc before adding more (journal-referenced blobs are GC roots).'
	)
}
