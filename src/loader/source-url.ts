import { ManifoldError, requireThat } from '../errors.ts'
import {
	PROFILE_LIMIT_BYTES,
	profileCachePath,
	requireCacheCapacity,
	sha256Hex,
	writeCachedProfile
} from './cache.ts'
import { validateProfile } from './schema.ts'
import type { Profile } from '../types/profile.ts'

const MAX_REDIRECTS = 3
const DEFAULT_TIMEOUT_MS = 30_000
const PROFILE_NAME = /^[A-Za-z0-9_-]{1,64}$/
const VERSION_SEGMENT = /^[A-Za-z0-9._-]{1,64}$/

export interface UrlSource {
	kind: 'url'
	url: string
}
export interface UrlFetchResult {
	bytes: Buffer
	sha256: string
	size: number
	commit: null
	cachePath: string
	profile: Profile
}
export interface UrlFetchOptions {
	/** Deterministic transport seams for tests; production callers omit these. */
	fetch?: (url: string, init: RequestInit) => Promise<Response>
	timeoutMs?: number
}

function invalid(message: string): ManifoldError {
	return new ManifoldError('INVALID_REQUEST', message)
}

function transport(message: string): ManifoldError {
	return new ManifoldError('TRANSPORT_DEGRADED', message)
}

function loopback(hostname: string): boolean {
	const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
	return (
		host === 'localhost' ||
		host.endsWith('.localhost') ||
		host === '::1' ||
		host === '0:0:0:0:0:0:0:1' ||
		host === '::' ||
		host.startsWith('::ffff:127.') ||
		/^127\./.test(host) ||
		host === '0.0.0.0'
	)
}

function traversal(value: string): boolean {
	let decoded: string
	try {
		decoded = decodeURIComponent(value)
	} catch {
		return true
	}
	return decoded.split(/[\\/]+/).includes('..') || decoded.includes('..')
}

export function validateUrlSource(input: UrlSource): UrlSource {
	requireThat(
		input && input.kind === 'url' && typeof input.url === 'string',
		'INVALID_REQUEST',
		'Invalid URL source.'
	)
	const value = input.url
	requireThat(
		value.length >= 1 && value.length <= 2048,
		'INVALID_REQUEST',
		'URL source is too long.'
	)
	requireThat(
		!/[\u0000-\u001f\u007f\s]/.test(value),
		'INVALID_REQUEST',
		'URL source contains control characters or whitespace.'
	)
	requireThat(
		!value.includes('?') && !value.includes('#') && !value.includes('\\'),
		'INVALID_REQUEST',
		'URL source must not contain a query, fragment or backslash.'
	)
	requireThat(
		!traversal(value),
		'INVALID_REQUEST',
		'URL source contains a traversal segment.'
	)
	let parsed: URL
	try {
		parsed = new URL(value)
	} catch {
		throw invalid('URL source is not a valid URL.')
	}
	requireThat(
		parsed.protocol === 'https:',
		'INVALID_REQUEST',
		'URL source must use https.'
	)
	requireThat(
		!parsed.username && !parsed.password,
		'INVALID_REQUEST',
		'URL source must not contain userinfo or credentials.'
	)
	requireThat(
		!parsed.search && !parsed.hash,
		'INVALID_REQUEST',
		'URL source must not contain a query or fragment.'
	)
	requireThat(
		parsed.hostname.length > 0,
		'INVALID_REQUEST',
		'URL source has no host.'
	)
	requireThat(
		!loopback(parsed.hostname),
		'INVALID_REQUEST',
		'URL source must not use a loopback host.'
	)
	requireThat(
		parsed.pathname.length <= 1024,
		'INVALID_REQUEST',
		'URL source path is too long.'
	)
	return { kind: 'url', url: value.replace(/\/+$/, '') }
}

function profileName(value: string): string {
	requireThat(
		typeof value === 'string' && PROFILE_NAME.test(value),
		'INVALID_REQUEST',
		'Invalid profile name.'
	)
	return value
}

function versionSegment(value: string): string {
	requireThat(
		typeof value === 'string' &&
			VERSION_SEGMENT.test(value) &&
			value !== '.' &&
			value !== '..',
		'INVALID_REQUEST',
		'Invalid URL profile version.'
	)
	return value
}

function isRedirect(status: number): boolean {
	return (
		status === 301 ||
		status === 302 ||
		status === 303 ||
		status === 307 ||
		status === 308
	)
}

async function request(
	fetcher: NonNullable<UrlFetchOptions['fetch']>,
	url: string,
	timeoutMs: number
): Promise<Response> {
	const controller = new AbortController()
	let fail: (error: unknown) => void = () => {}
	const timeout = new Promise<never>((_, reject) => {
		fail = reject
	})
	const timer = setTimeout(() => {
		controller.abort()
		fail(transport('URL source fetch timed out; no profile state changed.'))
	}, timeoutMs)
	try {
		return await Promise.race([
			fetcher(url, {
				redirect: 'manual',
				signal: controller.signal,
				headers: { 'accept-encoding': 'identity' }
			}),
			timeout
		])
	} catch (error) {
		if (error instanceof ManifoldError) throw error
		throw transport('URL source fetch failed; no profile state changed.')
	} finally {
		clearTimeout(timer)
	}
}

function checkLength(size: number, expected: number | null): void {
	requireThat(size > 0, 'INVALID_REQUEST', 'Profile is empty.')
	requireThat(
		size <= PROFILE_LIMIT_BYTES,
		'INVALID_REQUEST',
		'Profile exceeds 128 KiB.'
	)
	requireThat(
		expected === null || size === expected,
		'TRANSPORT_DEGRADED',
		'URL source body did not match Content-Length; no profile state changed.'
	)
}

type BodyReader = ReadableStreamDefaultReader<Uint8Array>

async function cancelBody(
	response: Response,
	reader?: BodyReader
): Promise<void> {
	try {
		if (reader) await reader.cancel()
		else if (response.body) await response.body.cancel()
	} catch {
		/* preserve the original refusal */
	}
}

async function readBody(response: Response): Promise<Buffer> {
	let reader: BodyReader | undefined
	try {
		const declared = response.headers.get('content-length')
		let expected: number | null = null
		if (declared !== null) {
			requireThat(
				/^\d+$/.test(declared),
				'TRANSPORT_DEGRADED',
				'URL source returned an invalid Content-Length; no profile state changed.'
			)
			expected = Number(declared)
			requireThat(
				expected <= PROFILE_LIMIT_BYTES,
				'INVALID_REQUEST',
				'Profile exceeds 128 KiB.'
			)
		}
		if (!response.body) {
			const body = Buffer.from(await response.arrayBuffer())
			checkLength(body.length, expected)
			return body
		}
		reader = response.body.getReader()
		const chunks: Buffer[] = []
		let size = 0
		for (;;) {
			const { done, value } = await reader.read()
			if (done) break
			size += value.byteLength
			if (size > PROFILE_LIMIT_BYTES) throw invalid('Profile exceeds 128 KiB.')
			chunks.push(Buffer.from(value))
		}
		checkLength(size, expected)
		return Buffer.concat(chunks, size)
	} catch (error) {
		await cancelBody(response, reader)
		throw error
	}
}

async function completeBody(response: Response): Promise<Buffer> {
	try {
		return await readBody(response)
	} catch (error) {
		if (error instanceof ManifoldError) throw error
		throw transport(
			'URL source body could not be read completely; no profile state changed.'
		)
	}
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

export async function fetchUrlProfile(
	root: string,
	source: UrlSource,
	profile: string,
	version: string,
	options: UrlFetchOptions = {}
): Promise<UrlFetchResult> {
	const checked = validateUrlSource(source)
	const id = profileName(profile)
	const release = versionSegment(version)
	const fetcher = options.fetch ?? fetch
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
	requireThat(
		Number.isInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= 120_000,
		'INVALID_REQUEST',
		'URL source timeout is invalid.'
	)
	requireCacheCapacity(root, 0)

	let current = `${checked.url}/manifold/${id}/${release}/profile.json`
	let redirects = 0
	for (;;) {
		const response = await request(fetcher, current, timeoutMs)
		if (isRedirect(response.status)) {
			try {
				requireThat(
					redirects < MAX_REDIRECTS,
					'TRANSPORT_DEGRADED',
					'URL source exceeded 3 redirects; no profile state changed.'
				)
				redirects += 1
				const location = response.headers.get('location')
				requireThat(
					location,
					'TRANSPORT_DEGRADED',
					'URL source redirect has no location.'
				)
				let next: URL
				try {
					next = new URL(location, current)
				} catch {
					throw transport('URL source redirect is invalid.')
				}
				validateUrlSource({ kind: 'url', url: next.href })
				current = next.href
			} finally {
				await cancelBody(response)
			}
			continue
		}
		if (response.status !== 200) {
			await cancelBody(response)
			throw transport(
				`URL source returned HTTP ${response.status}; no profile state changed.`
			)
		}
		const bytes = await completeBody(response)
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
			commit: null,
			cachePath: profileCachePath(root, cached),
			profile: parsed
		}
	}
}
