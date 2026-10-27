import { randomBytes } from 'node:crypto'
import { ManifoldError, requireThat } from '../../errors.ts'
import { digest } from '../../policy.ts'
import { rebindPolicyTo } from '../../storage/database.ts'
import type { RebindTarget } from '../../storage/database.ts'
import type { Limits } from '../../types/limits.ts'
import { teamsBlueprintDigest } from '../../teams-blueprint.ts'
import type { Profile } from '../../types/profile.ts'
import { readCachedProfile, sha256Hex } from '../cache.ts'
import { composeExpanded, compositionSourceDigest, selectedNames } from '../compose.ts'
import { assertSelectedLockConsistency, readSelected } from '../selected.ts'
import { expandProfile } from '../expand.ts'
import type { ProfileLock, ProfilePointer, ProfileSource } from '../index.ts'
import { validateProfile } from '../schema.ts'
import {
	applyForward,
	deleteJournal,
	readJournal,
	recoverJournal,
	writeJournal,
	writeJournalExclusive
} from './journal.ts'
import type { Journal } from './journal.ts'
import { readClone, readDbMetadata } from './state.ts'
import type { CloneBody, DbMetadata } from './state.ts'

export interface ProfileCommandContext {
	trusted: boolean
	liveBinding?: boolean
	fetch?: (url: string, init: RequestInit) => Promise<Response>
	timeoutMs?: number
}

export const PROFILE_COMMANDS = ['add', 'update', 'use', 'switch', 'clone', 'remove', 'status', 'recover', 'gc'] as const;
export const PROFILE_HELP = PROFILE_COMMANDS.join(', ');

export interface ProfileCommandResult {
	ok: true
	command: string
	[key: string]: unknown
}

export type PointerEntry = ProfilePointer['profiles'][string]
export type LockEntry = ProfileLock['profiles'][string]
export type Resolved = LockEntry['resolved']

export interface UseTarget {
	name: string
	bytes: Buffer
	profile: Profile
	expanded: ReturnType<typeof expandProfile>
	sourceDigest: string
	target: RebindTarget
	entry: Extract<PointerEntry, { mode: 'use' }>
	lockEntry: LockEntry
}

export interface CloneTarget {
	name: string
	bytes: Buffer
	profile: Profile
	expanded: ReturnType<typeof expandProfile>
	sourceDigest: string
	target: RebindTarget
}

export interface CompositionTarget {
	names: string[]
	expanded: ReturnType<typeof expandProfile>
	sourceDigest: string
	target: RebindTarget
}

export function invalid(message: string): ManifoldError {
	return new ManifoldError('INVALID_REQUEST', message)
}

export function parseProfile(bytes: Buffer): Profile {
	let value: unknown
	try {
		value = JSON.parse(bytes.toString('utf8'))
	} catch {
		throw invalid('Compact profile is not valid JSON.')
	}
	try {
		return validateProfile(value)
	} catch (error) {
		if (error instanceof ManifoldError) throw error
		throw invalid('Invalid compact profile.')
	}
}

export function targetOf(
	manifest: ReturnType<typeof expandProfile>['manifest'],
	teams: ReturnType<typeof expandProfile>['teams'],
	limits: Limits
): RebindTarget {
	return {
		manifest,
		teams,
		limits,
		policyDigest: digest(manifest),
		blueprintDigest: teams ? teamsBlueprintDigest(teams) : '',
		limitsDigest: digest(limits)
	}
}

export function rebind(
	target: RebindTarget | null,
	database: DbMetadata | null
): Journal['rebind'] {
	return {
		needed: Boolean(
			database &&
			target &&
			(database.policy !== target.policyDigest ||
				database.blueprint !== target.blueprintDigest)
		),
		fromPolicy: database?.policy ?? '',
		fromBlueprint: database?.blueprint ?? '',
		toPolicy: target?.policyDigest ?? '',
		toBlueprint: target?.blueprintDigest ?? ''
	}
}

export function journal(
	operation: Journal['operation'],
	reason: string,
	fromPointer: ProfilePointer | null,
	fromLock: ProfileLock | null,
	toPointer: ProfilePointer | null,
	toLock: ProfileLock | null,
	cloneAction: Journal['cloneAction'] = 'none',
	clone: CloneBody | null = null,
	rebindState: Journal['rebind'] = {
		needed: false,
		fromPolicy: '',
		fromBlueprint: '',
		toPolicy: '',
		toBlueprint: ''
	},
	affectsActive = false
): Journal {
	return {
		format: 1,
		operation,
		phase: 'prepared',
		affectsActive,
		reason,
		token: randomBytes(16).toString('hex'),
		from: { pointer: fromPointer, lock: fromLock },
		to: { pointer: toPointer, lock: toLock },
		cloneAction,
		clone,
		rebind: rebindState,
		startedAt: Date.now()
	}
}

export function useEntry(source: ProfileSource, version: string): PointerEntry {
	return source.kind === 'git'
		? { mode: 'use', source: { kind: 'git', url: source.url }, version }
		: { mode: 'use', source: { kind: 'url', url: source.url }, version }
}

export function lockEntry(
	source: ProfileSource,
	version: string,
	resolved: Resolved
): LockEntry {
	return source.kind === 'git'
		? {
				source: { kind: 'git', url: source.url },
				version,
				resolved,
				fetchedAt: Date.now()
			}
		: {
				source: { kind: 'url', url: source.url },
				version,
				resolved,
				fetchedAt: Date.now()
			}
}

export function newLock(
	lock: ProfileLock | null,
	name: string,
	entry: LockEntry
): ProfileLock {
	return { format: 1, profiles: { ...(lock?.profiles ?? {}), [name]: entry } }
}

export function withoutLock(
	lock: ProfileLock | null,
	name: string
): ProfileLock | null {
	const profiles = { ...(lock?.profiles ?? {}) }
	delete profiles[name]
	return Object.keys(profiles).length ? { format: 1, profiles } : null
}

export function withProfile(
	pointer: ProfilePointer,
	name: string,
	entry: PointerEntry
): ProfilePointer {
	return { ...pointer, profiles: { ...pointer.profiles, [name]: entry } }
}

export function withoutProfile(pointer: ProfilePointer, name: string): ProfilePointer {
	const profiles = { ...pointer.profiles }
	delete profiles[name]
	return { ...pointer, profiles }
}

export function useEntryTarget(
	pointer: ProfilePointer,
	lock: ProfileLock | null,
	name: string
): {
	entry: Extract<PointerEntry, { mode: 'use' }>
	lockEntry: LockEntry | undefined
} {
	const entry = pointer.profiles[name]
	requireThat(
		entry?.mode === 'use',
		'INVALID_REQUEST',
		'Profile ' + name + ' is not a use profile.'
	)
	const lockEntry = lock?.profiles[name]
	if (lockEntry) {
		requireThat(
			lockEntry.source.kind === entry.source.kind &&
				lockEntry.source.url === entry.source.url &&
				lockEntry.version === entry.version,
			'STORAGE_UNAVAILABLE',
			'Pointer and lock disagree for ' +
				name +
				'; run /manifold-profile update ' +
				name +
				'.'
		)
		requireThat(
			entry.source.kind === 'git'
				? lockEntry.resolved.commit !== null
				: lockEntry.resolved.commit === null,
			'STORAGE_UNAVAILABLE',
			'Profile lock commit does not match source kind for ' + name + '.'
		)
	}
	return { entry: entry as Extract<PointerEntry, { mode: 'use' }>, lockEntry }
}

export function useTarget(
	root: string,
	pointer: ProfilePointer,
	lock: ProfileLock | null,
	name: string
): UseTarget {
	const { entry, lockEntry } = useEntryTarget(pointer, lock, name)
	requireThat(
		lockEntry,
		'STORAGE_UNAVAILABLE',
		'Profile lock entry is missing for ' +
			name +
			'; run /manifold-profile update ' +
			name +
			'.'
	)
	const bytes = readCachedProfile(root, lockEntry.resolved.sha256)
	requireThat(
		bytes.length === lockEntry.resolved.bytes,
		'STORAGE_UNAVAILABLE',
		'Profile cache size mismatch for ' +
			name +
			'; run /manifold-profile update ' +
			name +
			'.'
	)
	const profile = parseProfile(bytes)
	const expanded = expandProfile(profile, pointer.projectId, root)
	return {
		name,
		bytes,
		profile,
		expanded,
		sourceDigest: lockEntry.resolved.sha256,
		target: targetOf(expanded.manifest, expanded.teams, pointer.limits),
		entry: entry as Extract<PointerEntry, { mode: 'use' }>,
		lockEntry
	}
}

export function cloneTarget(
	root: string,
	pointer: ProfilePointer,
	name: string
): CloneTarget {
	const bytes = readClone(root, name)
	const profile = parseProfile(bytes)
	const expanded = expandProfile(profile, pointer.projectId, root)
	return {
		name,
		bytes,
		profile,
		expanded,
		sourceDigest: sha256Hex(bytes),
		target: targetOf(expanded.manifest, expanded.teams, pointer.limits)
	}
}

// The effective target for the selected inputs. Single-profile mode keeps the
// existing per-profile target; composition merges every explicitly selected input.
export function compositionTarget(
	root: string,
	pointer: ProfilePointer,
	lock: ProfileLock | null
): CompositionTarget {
	const names = selectedNames(pointer)
	if (names === null) {
		const active = pointer.active
		requireThat(active, 'INVALID_REQUEST', 'No active profile.')
		const mode = pointer.profiles[active]?.mode
		requireThat(mode, 'STORAGE_UNAVAILABLE',
			'Active profile ' + active + ' is missing from the pointer.')
		const loaded = mode === 'use'
			? useTarget(root, pointer, lock, active)
			: cloneTarget(root, pointer, active)
		return { names: [active], expanded: loaded.expanded, sourceDigest: loaded.sourceDigest,
			target: loaded.target }
	}
	assertSelectedLockConsistency(pointer, lock, names)
	const inputs = names.map(name => {
		const loaded = readSelected(root, pointer, lock, name, true)
		return { name, sourceDigest: loaded.sourceDigest,
			manifest: loaded.expanded.manifest, teams: loaded.expanded.teams }
	})
	const expanded = composeExpanded(inputs, root)
	return { names, expanded, sourceDigest: compositionSourceDigest(inputs),
		target: targetOf(expanded.manifest, expanded.teams, pointer.limits) }
}

export function sourceFromArgument(value: string): ProfileSource {
	if (value.startsWith('{')) {
		let parsed: unknown
		try {
			parsed = JSON.parse(value)
		} catch {
			throw invalid('SOURCE must be JSON or git:/url: text.')
		}
		requireThat(
			parsed && typeof parsed === 'object' && !Array.isArray(parsed),
			'INVALID_REQUEST',
			'SOURCE must be a JSON object.'
		)
		const source = parsed as { kind?: unknown; url?: unknown }
		requireThat(
			(source.kind === 'git' || source.kind === 'url') &&
				typeof source.url === 'string',
			'INVALID_REQUEST',
			'SOURCE kind must be git or url with a url.'
		)
		return source.kind === 'git'
			? { kind: 'git', url: source.url }
			: { kind: 'url', url: source.url }
	}
	if (value.startsWith('git:')) return { kind: 'git', url: value.slice(4) }
	if (value.startsWith('url:')) return { kind: 'url', url: value.slice(4) }
	if (value.startsWith('https://')) return { kind: 'url', url: value }
	return { kind: 'git', url: value }
}

export async function fetchSource(
	root: string,
	source: ProfileSource,
	name: string,
	version: string,
	context: ProfileCommandContext
): Promise<{ bytes: Buffer; sha256: string; commit: string | null }> {
	if (source.kind === 'git') {
		const module = await import('../source-git.ts')
		return module.fetchGitProfile(root, source, name, version)
	}
	const module = await import('../source-url.ts')
	return module.fetchUrlProfile(root, source, name, version, {
		fetch: context.fetch,
		timeoutMs: context.timeoutMs
	})
}

export function dbFor(root: string, pointer: ProfilePointer): DbMetadata | null {
	const database = readDbMetadata(root)
	if (!database) return null
	requireThat(
		database.project === pointer.projectId,
		'STORAGE_UNAVAILABLE',
		'Database project differs from the profile pointer; preserve history.'
	)
	requireThat(
		database.root === root,
		'STORAGE_UNAVAILABLE',
		'Database root differs from the canonical project root; preserve history.'
	)
	return database
}

// The caller holds the shared operator lock. This never acquires it.
export async function transaction(
	root: string,
	entry: Journal,
	target: RebindTarget | null
): Promise<void> {
	requireThat(
		!readJournal(root),
		'CONFLICT',
		'A profile journal already exists; run /manifold-profile recover.'
	)
	writeJournalExclusive(root, entry)
	try {
		applyForward(root, entry)
		if (entry.rebind.needed) {
			requireThat(target, 'INVALID_REQUEST', 'Internal: missing rebind target.')
			rebindPolicyTo(root, target, entry.reason)
		}
		writeJournal(root, { ...entry, phase: 'committed' })
		deleteJournal(root)
	} catch (error) {
		try {
			recoverJournal(root, entry)
			deleteJournal(root)
		} catch {
			/* leave the journal for /manifold-profile recover */
		}
		throw error
	}
}

export function parseArgs(args: string): string[] {
	return args.trim().split(/\s+/).filter(Boolean)
}
