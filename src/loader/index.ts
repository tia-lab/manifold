import { z } from 'zod'
import { Id, WorkspaceSchema } from '../types/policy.ts'
import type { Manifest } from '../types/policy.ts'
import { InlineProjectSchema } from '../types/profile.ts'
import { LimitsSchema } from '../types/limits.ts'
import type { Limits } from '../types/limits.ts'
import type { TeamsBlueprint } from '../types/org.ts'
import { PROFILE_LIMIT_BYTES } from './cache.ts'
import { createLoader } from './load.ts'

const GIT_SCHEMES = new Set(['https', 'ssh', 'git', 'file'])
const GIT_VERSION = /^[A-Za-z0-9._/-]{1,256}$/
const URL_VERSION = /^[A-Za-z0-9._-]{1,64}$/

function traversal(value: string, anyDotDot: boolean): boolean {
	let decoded: string
	try {
		decoded = decodeURIComponent(value)
	} catch {
		return true
	}
	if (anyDotDot && decoded.includes('..')) return true
	if (decoded.split(/[\\/]+/).includes('..')) return true
	const scp = /^(?:[^@/:]+@)?[^/:]+:(.+)$/.exec(decoded)
	return Boolean(scp && scp[1].split(/[\\/]+/).includes('..'))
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

function gitSourceIssue(value: string): string | null {
	if (value.length < 1 || value.length > 2048) return 'Git source is too long.'
	if (/[\u0000-\u001f\u007f\s]/.test(value))
		return 'Git source contains control characters or whitespace.'
	if (value.includes('?') || value.includes('#') || value.includes('\\')) {
		return 'Git source must not contain a query, fragment or backslash.'
	}
	if (traversal(value, false)) return 'Git source contains a traversal segment.'
	const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(value)?.[1]?.toLowerCase()
	if (!scheme) {
		const scp = /^(?:([^@/:]+)@)?([^/:]+):(.+)$/.exec(value)
		if (!scp) return 'Git source is not a valid scp-like URL.'
		if (scp[1]?.includes(':')) return 'Git source must not contain a password.'
		if (!scp[2] || !scp[3]) return 'Git source has no host or path.'
		return null
	}
	if (!GIT_SCHEMES.has(scheme))
		return 'Git source must use https, ssh, git, file or scp-like syntax.'
	if (value.startsWith(scheme + '://')) {
		let parsed: URL
		try {
			parsed = new URL(value)
		} catch {
			return 'Git source is not a valid URL.'
		}
		if (parsed.protocol !== scheme + ':') return 'Git source scheme is invalid.'
		if (parsed.search || parsed.hash)
			return 'Git source must not contain a query or fragment.'
		if (scheme === 'ssh') {
			if (parsed.password) return 'Git source must not contain a password.'
		} else if (parsed.username || parsed.password) {
			return 'Git source must not contain userinfo or credentials.'
		}
		if (scheme === 'file') {
			if (parsed.pathname.length <= 1) return 'Git file source has no path.'
		} else if (parsed.hostname.length === 0) return 'Git source has no host.'
		return null
	}
	if (scheme !== 'git' && scheme !== 'file')
		return 'Git source scheme requires //.'
	return value.length > scheme.length + 1 ? null : 'Git source has no location.'
}

function urlSourceIssue(value: string): string | null {
	if (value.length < 1 || value.length > 2048) return 'URL source is too long.'
	if (/[\u0000-\u001f\u007f\s]/.test(value))
		return 'URL source contains control characters or whitespace.'
	if (value.includes('?') || value.includes('#') || value.includes('\\')) {
		return 'URL source must not contain a query, fragment or backslash.'
	}
	if (traversal(value, true)) return 'URL source contains a traversal segment.'
	let parsed: URL
	try {
		parsed = new URL(value)
	} catch {
		return 'URL source is not a valid URL.'
	}
	if (parsed.protocol !== 'https:') return 'URL source must use https.'
	if (parsed.username || parsed.password)
		return 'URL source must not contain userinfo or credentials.'
	if (parsed.search || parsed.hash)
		return 'URL source must not contain a query or fragment.'
	if (parsed.hostname.length === 0) return 'URL source has no host.'
	if (loopback(parsed.hostname))
		return 'URL source must not use a loopback host.'
	if (parsed.pathname.length > 1024) return 'URL source path is too long.'
	return null
}

function gitVersionIssue(value: string): string | null {
	if (!GIT_VERSION.test(value)) return 'Invalid git version.'
	if (
		value.startsWith('-') ||
		value.startsWith('/') ||
		value.endsWith('/') ||
		value.endsWith('.')
	) {
		return 'Invalid git version.'
	}
	if (value.includes('..') || value.includes('//') || value.endsWith('.lock'))
		return 'Invalid git version.'
	return null
}

function urlVersionIssue(value: string): string | null {
	return URL_VERSION.test(value) && value !== '.' && value !== '..'
		? null
		: 'Invalid URL profile version.'
}

const GitSourceSchema = z
	.strictObject({ kind: z.literal('git'), url: z.string() })
	.superRefine((value, ctx) => {
		const issue = gitSourceIssue(value.url)
		if (issue) ctx.addIssue({ code: 'custom', path: ['url'], message: issue })
	})
const UrlSourceSchema = z
	.strictObject({ kind: z.literal('url'), url: z.string() })
	.superRefine((value, ctx) => {
		const issue = urlSourceIssue(value.url)
		if (issue) ctx.addIssue({ code: 'custom', path: ['url'], message: issue })
	})
const SourceSchema = z.union([GitSourceSchema, UrlSourceSchema])
const GitVersionSchema = z
	.string()
	.min(1)
	.max(256)
	.refine((value) => gitVersionIssue(value) === null, 'Invalid git version.')
const UrlVersionSchema = z
	.string()
	.min(1)
	.max(64)
	.refine(
		(value) => urlVersionIssue(value) === null,
		'Invalid URL profile version.'
	)
const GitUseSchema = z.strictObject({
	mode: z.literal('use'),
	source: GitSourceSchema,
	version: GitVersionSchema
})
const UrlUseSchema = z.strictObject({
	mode: z.literal('use'),
	source: UrlSourceSchema,
	version: UrlVersionSchema
})
const CloneProfileSchema = z.strictObject({ mode: z.literal('clone') })
const ProfileEntrySchema = z.union([
	GitUseSchema,
	UrlUseSchema,
	CloneProfileSchema
])
export const PointerSchema = z
	.strictObject({
		format: z.literal(1),
		projectId: Id,
		active: Id.nullable(),
		allow_multi_profile: z.boolean().optional(),
		active_profiles: z.array(Id).min(1).max(32).optional(),
		limits: LimitsSchema,
		workspace: WorkspaceSchema.optional(),
		profiles: z
			.record(Id, ProfileEntrySchema)
			.refine(
				(value) => Object.keys(value).length >= 1 && Object.keys(value).length <= 32,
				'1..32 profiles required.'
			)
	})
	.superRefine((value, ctx) => {
		if (!value.allow_multi_profile) {
			if (value.active_profiles !== undefined)
				ctx.addIssue({
					code: 'custom',
					path: ['active_profiles'],
					message: 'active_profiles requires allow_multi_profile: true.'
				})
			return
		}
		if (!value.active_profiles) {
			ctx.addIssue({
				code: 'custom',
				path: ['active_profiles'],
				message: 'active_profiles is required when allow_multi_profile is true.'
			})
			return
		}
		if (value.active === null)
			ctx.addIssue({
				code: 'custom',
				path: ['active'],
				message: 'active must name the primary profile.'
			})
		else if (value.active_profiles[0] !== value.active)
			ctx.addIssue({
				code: 'custom',
				path: ['active_profiles'],
				message: 'active must be the first selected profile.'
			})
		const seen = new Set<string>()
		for (const name of value.active_profiles) {
			if (seen.has(name))
				ctx.addIssue({
					code: 'custom',
					path: ['active_profiles'],
					message: 'Selected profile names must be unique.'
				})
			seen.add(name)
			if (!Object.hasOwn(value.profiles, name))
				ctx.addIssue({
					code: 'custom',
					path: ['active_profiles'],
					message: 'Selected profile ' + name + ' is missing from the catalog.'
				})
		}
	})
// The inline project file accepts the same optional project-level workspace
// block as the pointer; absent means the default single-root contract.
export const InlineProjectFileSchema = InlineProjectSchema.extend({
	workspace: WorkspaceSchema.optional()
})
export const ProjectFileSchema = z.union([InlineProjectFileSchema, PointerSchema])
const ResolvedSchema = z.strictObject({
	commit: z
		.string()
		.regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
		.nullable(),
	sha256: z.string().regex(/^[0-9a-f]{64}$/),
	bytes: z.number().int().min(1).max(PROFILE_LIMIT_BYTES)
})
const CommonLockEntry = {
	resolved: ResolvedSchema,
	fetchedAt: z.number().int().min(0)
}
const GitLockEntrySchema = z.strictObject({
	source: GitSourceSchema,
	version: GitVersionSchema,
	...CommonLockEntry
})
const UrlLockEntrySchema = z.strictObject({
	source: UrlSourceSchema,
	version: UrlVersionSchema,
	...CommonLockEntry
})
const LockEntrySchema = z.union([GitLockEntrySchema, UrlLockEntrySchema])
export const ProfileLockSchema = z.strictObject({
	format: z.literal(1),
	profiles: z
		.record(Id, LockEntrySchema)
		.refine(
			(value) => Object.keys(value).length <= 32,
			'At most 32 lock entries are allowed.'
		)
})

export type JsonValue =
	| null
	| boolean
	| number
	| string
	| JsonValue[]
	| { [key: string]: JsonValue }
export type ProfileSource = z.infer<typeof SourceSchema>
export type ProfilePointer = z.infer<typeof PointerSchema>
export type ProjectFile = z.infer<typeof ProjectFileSchema>
export type LockEntry = z.infer<typeof LockEntrySchema>
export type ProfileLock = z.infer<typeof ProfileLockSchema>

export interface LoaderSchemas {
	ProjectSchema: z.ZodType<ProjectFile>
	PointerSchema: z.ZodType<ProfilePointer>
	ProfileLockSchema: z.ZodType<ProfileLock>
}

export interface LoadedConfiguration {
	mode: 'inline' | 'profile'
	manifest: Manifest
	teams: TeamsBlueprint | undefined
	policyDigest: string
	blueprintDigest: string
	limits: Limits
	limitsDigest: string
	sourceDigest: string
	pointer: ProfilePointer | null
	lockEntry: LockEntry | null
	active: string | null
	allowMultiProfile: boolean
	activeProfiles: string[]
}

export const loadActiveConfiguration = createLoader({
	ProjectSchema: ProjectFileSchema,
	PointerSchema,
	ProfileLockSchema
})
export { expandProfile } from './expand.ts'
export type { ExpandedProfile } from './expand.ts'
export { validateProfile } from './schema.ts'
