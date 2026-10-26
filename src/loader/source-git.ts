import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { ManifoldError, requireThat } from '../errors.ts'
import { Id } from '../types/policy.ts'
import {
	PROFILE_LIMIT_BYTES,
	ensureCacheDirectories,
	gitCacheDir,
	profileCachePath,
	requireCacheCapacity,
	sha256Hex,
	writeCachedProfile
} from './cache.ts'
import { validateProfile } from './schema.ts'
import type { Profile } from '../types/profile.ts'

const GIT_TIMEOUT_MS = 30_000
const GIT_OUTPUT_LIMIT = 1_048_576
const FULL_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const GIT_VERSION = /^[A-Za-z0-9._/-]{1,256}$/
const GIT_SCHEMES = new Set(['https', 'ssh', 'git', 'file'])

export interface GitSource {
	kind: 'git'
	url: string
}
export interface GitFetchResult {
	bytes: Buffer
	sha256: string
	size: number
	commit: string
	cachePath: string
	profile: Profile
}

function invalid(message: string): ManifoldError {
	return new ManifoldError('INVALID_REQUEST', message)
}

function transport(message: string): ManifoldError {
	return new ManifoldError('TRANSPORT_DEGRADED', message)
}

function codeOf(error: unknown): string | undefined {
	return error && typeof error === 'object' && 'code' in error
		? String(error.code)
		: undefined
}

function traversal(value: string): boolean {
	let decoded: string
	try {
		decoded = decodeURIComponent(value)
	} catch {
		return true
	}
	const parts = decoded.split(/[\\/]+/)
	if (parts.includes('..')) return true
	const scp = /^(?:[^@/:]+@)?[^/:]+:(.+)$/.exec(decoded)
	return Boolean(scp && scp[1].split(/[\\/]+/).includes('..'))
}

export function validateGitSource(input: GitSource): GitSource {
	requireThat(
		input && input.kind === 'git' && typeof input.url === 'string',
		'INVALID_REQUEST',
		'Invalid git source.'
	)
	const value = input.url
	requireThat(
		value.length >= 1 && value.length <= 2048,
		'INVALID_REQUEST',
		'Git source is too long.'
	)
	requireThat(
		!/[\u0000-\u001f\u007f\s]/.test(value),
		'INVALID_REQUEST',
		'Git source contains control characters or whitespace.'
	)
	requireThat(
		!value.includes('?') && !value.includes('#') && !value.includes('\\'),
		'INVALID_REQUEST',
		'Git source must not contain a query, fragment or backslash.'
	)
	requireThat(
		!traversal(value),
		'INVALID_REQUEST',
		'Git source contains a traversal segment.'
	)

	const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(value)?.[1]?.toLowerCase()
	if (scheme) {
		requireThat(
			GIT_SCHEMES.has(scheme),
			'INVALID_REQUEST',
			'Git source must use https, ssh, git, file or scp-like syntax.'
		)
		if (value.startsWith(scheme + '://')) {
			let parsed: URL
			try {
				parsed = new URL(value)
			} catch {
				throw invalid('Git source is not a valid URL.')
			}
			requireThat(
				parsed.protocol === scheme + ':',
				'INVALID_REQUEST',
				'Git source scheme is invalid.'
			)
			requireThat(
				!parsed.search && !parsed.hash,
				'INVALID_REQUEST',
				'Git source must not contain a query or fragment.'
			)
			if (scheme === 'ssh') {
				requireThat(
					!parsed.password,
					'INVALID_REQUEST',
					'Git source must not contain a password.'
				)
			} else {
				requireThat(
					!parsed.username && !parsed.password,
					'INVALID_REQUEST',
					'Git source must not contain userinfo or credentials.'
				)
			}
			if (scheme === 'file')
				requireThat(
					parsed.pathname.length > 1,
					'INVALID_REQUEST',
					'Git file source has no path.'
				)
			else
				requireThat(
					parsed.hostname.length > 0,
					'INVALID_REQUEST',
					'Git source has no host.'
				)
		} else {
			requireThat(
				scheme === 'git' || scheme === 'file',
				'INVALID_REQUEST',
				'Git source scheme requires //.'
			)
			requireThat(
				value.length > scheme.length + 1,
				'INVALID_REQUEST',
				'Git source has no location.'
			)
		}
	} else {
		const scp = /^(?:([^@/:]+)@)?([^/:]+):(.+)$/.exec(value)
		requireThat(scp, 'INVALID_REQUEST', 'Git source is not a valid scp-like URL.')
		requireThat(
			!scp[1]?.includes(':'),
			'INVALID_REQUEST',
			'Git source must not contain a password.'
		)
		requireThat(
			scp[2].length > 0 && scp[3].length > 0,
			'INVALID_REQUEST',
			'Git source has no host or path.'
		)
	}
	return { kind: 'git', url: value }
}

export function validateGitVersion(input: string): string {
	requireThat(
		typeof input === 'string' && GIT_VERSION.test(input),
		'INVALID_REQUEST',
		'Invalid git version.'
	)
	requireThat(
		!input.startsWith('-') &&
			!input.startsWith('/') &&
			!input.endsWith('/') &&
			!input.endsWith('.'),
		'INVALID_REQUEST',
		'Invalid git version.'
	)
	requireThat(
		!input.includes('..') && !input.includes('//') && !input.endsWith('.lock'),
		'INVALID_REQUEST',
		'Invalid git version.'
	)
	return input
}

function gitEnvironment(): NodeJS.ProcessEnv {
	return { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' }
}

function git(
	args: string[],
	failure: 'TRANSPORT_DEGRADED' | 'STORAGE_UNAVAILABLE' = 'TRANSPORT_DEGRADED'
): string {
	try {
		const output = execFileSync('git', args, {
			encoding: 'utf8',
			timeout: GIT_TIMEOUT_MS,
			maxBuffer: GIT_OUTPUT_LIMIT,
			env: gitEnvironment(),
			stdio: ['ignore', 'pipe', 'ignore']
		})
		return output.trim()
	} catch {
		throw new ManifoldError(
			failure,
			failure === 'TRANSPORT_DEGRADED'
				? 'Git source operation failed; no profile state changed. Verify the source and run update with a ref version.'
				: 'Git cache operation failed; verify the cache and retry add or update.'
		)
	}
}

function tryGit(args: string[]): string | null {
	try {
		return git(args)
	} catch {
		return null
	}
}

function gitBuffer(args: string[], profile: string): Buffer {
	try {
		const output = execFileSync('git', args, {
			timeout: GIT_TIMEOUT_MS,
			maxBuffer: PROFILE_LIMIT_BYTES + 1,
			env: gitEnvironment(),
			stdio: ['ignore', 'pipe', 'ignore']
		})
		return Buffer.isBuffer(output) ? output : Buffer.from(output)
	} catch {
		throw new ManifoldError(
			'STORAGE_UNAVAILABLE',
			'Git profile object is unreadable at the pinned commit; run /manifold-profile update ' +
				profile +
				' with a valid ref.'
		)
	}
}

function ensureBare(directory: string): void {
	try {
		const stat = lstatSync(directory)
		requireThat(
			stat.isDirectory() && !stat.isSymbolicLink(),
			'DENIED',
			'Git cache path must be a real directory.'
		)
	} catch (error) {
		if (codeOf(error) !== 'ENOENT') throw error
	}
	if (!existsSync(join(directory, 'HEAD')))
		git(['init', '--bare', '--quiet', directory], 'STORAGE_UNAVAILABLE')
}

function resolveRef(
	url: string,
	version: string
): { commit: string; ref: string } {
	const refs =
		version === 'HEAD'
			? ['HEAD']
			: version.startsWith('refs/')
				? [version, version + '^{}']
				: [
						'refs/tags/' + version,
						'refs/tags/' + version + '^{}',
						'refs/heads/' + version
					]
	const output = git(['ls-remote', url, ...refs])
	const advertised = new Map<string, string>()
	for (const line of output.split('\n')) {
		const [sha, ref] = line.split('\t')
		if (sha && ref) advertised.set(ref, sha)
	}
	const tag =
		version === 'HEAD'
			? 'HEAD'
			: version.startsWith('refs/')
				? version
				: 'refs/tags/' + version
	const head =
		version === 'HEAD'
			? 'HEAD'
			: version.startsWith('refs/')
				? version
				: 'refs/heads/' + version
	const peeled = advertised.get(tag + '^{}')
	if (peeled) return { commit: peeled, ref: tag }
	const tagged = advertised.get(tag)
	if (tagged) return { commit: tagged, ref: tag }
	const headed = advertised.get(head)
	if (headed) return { commit: headed, ref: head }
	throw transport(
		'Git ref was not advertised by the source; run update with a valid ref version.'
	)
}

function pinCommit(
	url: string,
	version: string
): { commit: string; ref: string | null } {
	if (FULL_COMMIT.test(version)) return { commit: version, ref: null }
	const resolved = resolveRef(url, version)
	return { commit: resolved.commit, ref: resolved.ref }
}

function fetchPinned(
	cacheDirectory: string,
	url: string,
	commit: string,
	ref: string | null
): void {
	const byId = tryGit([
		'--git-dir',
		cacheDirectory,
		'fetch',
		'--depth=1',
		'--no-tags',
		'--quiet',
		url,
		commit
	])
	if (byId !== null) {
		const fetched = tryGit([
			'--git-dir',
			cacheDirectory,
			'rev-parse',
			'--verify',
			'FETCH_HEAD^{commit}'
		])
		requireThat(
			fetched === commit,
			'TRANSPORT_DEGRADED',
			'Git source returned a different commit; run update.'
		)
		return
	}
	if (ref !== null) {
		const fallback = tryGit([
			'--git-dir',
			cacheDirectory,
			'fetch',
			'--depth=1',
			'--no-tags',
			'--quiet',
			url,
			ref
		])
		requireThat(
			fallback !== null,
			'TRANSPORT_DEGRADED',
			'Git source fetch failed; no profile state changed. Verify the source and run update.'
		)
		const fetched = tryGit([
			'--git-dir',
			cacheDirectory,
			'rev-parse',
			'--verify',
			'FETCH_HEAD^{commit}'
		])
		requireThat(
			fetched === commit,
			'TRANSPORT_DEGRADED',
			'Git ref moved during fetch; run update with the ref version.'
		)
		return
	}
	const fallback = tryGit([
		'--git-dir',
		cacheDirectory,
		'fetch',
		'--depth=1',
		'--no-tags',
		'--quiet',
		url,
		'+refs/heads/*:refs/manifold/heads/*',
		'+refs/tags/*:refs/manifold/tags/*'
	])
	requireThat(
		fallback !== null,
		'TRANSPORT_DEGRADED',
		'Git source fetch failed; no profile state changed. Verify the source and run update.'
	)
	requireThat(
		tryGit([
			'--git-dir',
			cacheDirectory,
			'cat-file',
			'-e',
			commit + '^{commit}'
		]) !== null,
		'TRANSPORT_DEGRADED',
		'Git commit was not present in the source heads or tags; run update with a ref version.'
	)
}

function parseProfile(bytes: Buffer): Profile {
	let value: unknown
	try {
		value = JSON.parse(bytes.toString('utf8'))
	} catch {
		throw invalid('Profile is not valid JSON.')
	}
	return validateProfile(value)
}

export function fetchGitProfile(
	root: string,
	source: GitSource,
	profile: string,
	version: string
): GitFetchResult {
	const checked = validateGitSource(source)
	requireThat(
		Id.safeParse(profile).success,
		'INVALID_REQUEST',
		'Invalid profile name.'
	)
	const release = validateGitVersion(version)
	requireCacheCapacity(root, 0)
	const cacheDirectory = gitCacheDir(root, checked.url)
	ensureCacheDirectories(root)
	ensureBare(cacheDirectory)
	const pinned = pinCommit(checked.url, release)
	fetchPinned(cacheDirectory, checked.url, pinned.commit, pinned.ref)
	requireCacheCapacity(root, 0)

	requireThat(
		tryGit([
			'--git-dir',
			cacheDirectory,
			'cat-file',
			'-e',
			pinned.commit + '^{commit}'
		]) !== null,
		'TRANSPORT_DEGRADED',
		'Git source did not provide the pinned commit; run update.'
	)
	const object = pinned.commit + ':manifold/' + profile + '/profile.json'
	const sizeText = tryGit([
		'--git-dir',
		cacheDirectory,
		'cat-file',
		'-s',
		object
	])
	requireThat(
		sizeText !== null,
		'STORAGE_UNAVAILABLE',
		'Git profile object is missing or unreadable at the pinned commit; run /manifold-profile update ' +
			profile +
			' with a valid ref.'
	)
	const size = Number(sizeText)
	requireThat(
		Number.isInteger(size) && size >= 1,
		'INVALID_REQUEST',
		'Git profile blob size is invalid.'
	)
	requireThat(
		size <= PROFILE_LIMIT_BYTES,
		'INVALID_REQUEST',
		'Profile exceeds 128 KiB.'
	)
	const bytes = gitBuffer(
		['--git-dir', cacheDirectory, 'cat-file', 'blob', object],
		profile
	)
	requireThat(
		bytes.length === size,
		'STORAGE_UNAVAILABLE',
		'Git profile object did not match its recorded size; run /manifold-profile update ' +
			profile +
			' with a valid ref.'
	)
	const parsed = parseProfile(bytes)
	const sha256 = sha256Hex(bytes)
	const cached = writeCachedProfile(root, bytes, {
		validate: (temp) => {
			parseProfile(temp)
		}
	})
	requireThat(
		cached === sha256,
		'STORAGE_UNAVAILABLE',
		'Profile cache write did not match the fetched bytes; verify the cache and retry add or update.'
	)
	return {
		bytes,
		sha256,
		size: bytes.length,
		commit: pinned.commit,
		cachePath: profileCachePath(root, cached),
		profile: parsed
	}
}
