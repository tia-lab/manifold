import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { requireThat, safeError } from '../../errors.ts';
import { digest, projectRoot } from '../../policy.ts';
import { teamsBlueprintDigest } from '../../teams-blueprint.ts';
import type { InlineProject } from '../../types/profile.ts';
import type { ProfileLock } from '../index.ts';
import { cacheBytes, profileCachePath, readCachedProfile, sha256Hex } from '../cache.ts';
import { expandProfile } from '../expand.ts';
import { readOperatorLock } from '../lock.ts';
import type { OperatorLock } from '../lock.ts';
import { trackedModeWarning } from '../paths.ts';
import { readJournal } from './journal.ts';
import type { Journal } from './journal.ts';
import { compositionTarget, parseProfile } from './shared.ts';
import type { PointerEntry, ProfileCommandResult } from './shared.ts';
import { clonePath, readClone, readDbMetadata, readLock, readProject } from './state.ts';
import type { DbMetadata } from './state.ts';

interface ProfileStatus {
	mode: 'use' | 'clone'
	source?: unknown
	version?: string
	commit?: string | null
	sha256?: string
	bytes?: number
	cachePath?: string
	cacheMatch?: boolean
	clonePath?: string
	cloneMatch?: boolean
	policyDigest?: string
	blueprintDigest?: string
	error?: string
}

function profileStatus(
	root: string,
	projectId: string,
	name: string,
	entry: PointerEntry,
	lock: ProfileLock | null
): ProfileStatus {
	try {
		if (entry.mode === 'clone') {
			const bytes = readClone(root, name)
			const expanded = expandProfile(parseProfile(bytes), projectId, root)
			return {
				mode: 'clone',
				clonePath: clonePath(root, name),
				cloneMatch: true,
				sha256: sha256Hex(bytes),
				bytes: bytes.length,
				policyDigest: digest(expanded.manifest),
				blueprintDigest: expanded.teams ? teamsBlueprintDigest(expanded.teams) : ''
			}
		}
		const lockEntry = lock?.profiles[name]
		requireThat(
			lockEntry,
			'STORAGE_UNAVAILABLE',
			'Profile lock entry is missing for ' +
				name +
				'; run /manifold profile update ' +
				name +
				'.'
		)
		const bytes = readCachedProfile(root, lockEntry.resolved.sha256)
		const expanded = expandProfile(parseProfile(bytes), projectId, root)
		return {
			mode: 'use',
			source: entry.source,
			version: entry.version,
			commit: lockEntry.resolved.commit,
			sha256: lockEntry.resolved.sha256,
			bytes: lockEntry.resolved.bytes,
			cachePath: profileCachePath(root, lockEntry.resolved.sha256),
			cacheMatch: bytes.length === lockEntry.resolved.bytes,
			policyDigest: digest(expanded.manifest),
			blueprintDigest: expanded.teams ? teamsBlueprintDigest(expanded.teams) : ''
		}
	} catch (error) {
		return { mode: entry.mode === 'clone' ? 'clone' : 'use', error: safeError(error).code }
	}
}

function inlineStatus(
	root: string,
	profile: InlineProject
): { policyDigest?: string; blueprintDigest?: string; error?: string } {
	try {
		const expanded = expandProfile(profile, profile.projectId, root)
		return {
			policyDigest: digest(expanded.manifest),
			blueprintDigest: expanded.teams ? teamsBlueprintDigest(expanded.teams) : ''
		}
	} catch (error) {
		return { error: safeError(error).code }
	}
}

function dbCounts(root: string): Record<string, number> | null {
	const metadata = readDbMetadata(root)
	if (!metadata) return null
	let database: DatabaseSync | undefined
	try {
		database = new DatabaseSync(
			join(root, '.pi/manifold/state/manifold.sqlite'),
			{ readOnly: true, timeout: 5000 }
		)
		const count = (sql: string) =>
			Number((database!.prepare(sql).get() as { n: number }).n)
		return {
			liveAttempts: count(
				'SELECT COUNT(*) AS n FROM attempts WHERE ended_at IS NULL'
			),
			activeAssignments: count(
				"SELECT COUNT(*) AS n FROM assignments WHERE state IN ('assigned','reported','finalized','completion_sent')"
			),
			activeClaims: count(
				'SELECT COUNT(*) AS n FROM claims WHERE released_at IS NULL'
			),
			pendingLaunches: count(
				"SELECT COUNT(*) AS n FROM launches WHERE state IN ('requested','launching','uncertain')"
			),
			waitingExpectations: count(
				"SELECT COUNT(*) AS n FROM expectations WHERE state='waiting'"
			),
			pendingMessages: count(
				'SELECT COUNT(*) AS n FROM messages WHERE processed_at IS NULL'
			)
		}
	} catch {
		return null
	} finally {
		database?.close()
	}
}

function dbStatus(
	root: string,
	metadata: DbMetadata | null,
	projectId: string,
	policyDigest: string | undefined,
	blueprintDigest: string | undefined
): Record<string, unknown> {
	return metadata
		? {
				present: true,
				project: metadata.project,
				root: metadata.root,
				policy: metadata.policy,
				blueprint: metadata.blueprint,
				projectMatch: metadata.project === projectId,
				rootMatch: metadata.root === root,
				policyMatch:
					policyDigest !== undefined ? metadata.policy === policyDigest : null,
				blueprintMatch:
					blueprintDigest !== undefined
						? metadata.blueprint === blueprintDigest
						: null,
				counts: dbCounts(root)
			}
		: { present: false }
}

function runtimeStatus(
	journal: Journal | null,
	operator: OperatorLock | null,
	cache: number
): Record<string, unknown> {
	return {
		journal: journal
			? {
					present: true,
					operation: journal.operation,
					phase: journal.phase,
					affectsActive: journal.affectsActive,
					recover: '/manifold profile recover'
				}
			: { present: false },
		lock: operator
			? {
					pid: operator.pid,
					command: operator.command,
					startedAt: operator.startedAt
				}
			: null,
		cacheBytes: cache
	}
}

function modeWarnings(paths: string[]): { path: string; mode: number }[] {
	return paths
		.map((path) => trackedModeWarning(path))
		.filter((warning): warning is { path: string; mode: number } =>
			Boolean(warning)
		)
}

export function statusCommand(
	rootInput: string,
	name?: string
): ProfileCommandResult {
	const root = projectRoot(rootInput)
	const project = readProject(root)
	const journal = readJournal(root)
	const metadata = readDbMetadata(root)
	const operator = readOperatorLock(root)
	const cache = cacheBytes(root)
	if (project.kind === 'inline') {
		requireThat(
			name === undefined,
			'INVALID_REQUEST',
			'Inline project.json has no named profiles.'
		)
		const inline = inlineStatus(root, project.profile)
		return {
			ok: true,
			command: 'status',
			mode: 'inline',
			projectId: project.profile.projectId,
			active: null,
			allowMultiProfile: false,
			activeProfiles: [],
			profiles: {},
			...(inline.policyDigest !== undefined
				? { policyDigest: inline.policyDigest }
				: {}),
			...(inline.blueprintDigest !== undefined
				? { blueprintDigest: inline.blueprintDigest }
				: {}),
			...(inline.error ? { error: inline.error } : {}),
			db: dbStatus(
				root,
				metadata,
				project.profile.projectId,
				inline.policyDigest,
				inline.blueprintDigest
			),
			...runtimeStatus(journal, operator, cache),
			trackedModeWarnings: modeWarnings([
				join(root, '.pi/manifold/project.json')
			])
		}
	}
	const pointer = project.pointer
	const lock = readLock(root)
	if (name !== undefined)
		requireThat(
			pointer.profiles[name],
			'INVALID_REQUEST',
			'Unknown profile ' + name + '.'
		)
	const selectedEntries =
		name === undefined
			? Object.entries(pointer.profiles)
			: [[name, pointer.profiles[name]] as const]
	const profiles: Record<string, ProfileStatus> = {}
	for (const [id, entry] of selectedEntries)
		profiles[id] = profileStatus(root, pointer.projectId, id, entry, lock)
	const activeStatus = pointer.active ? profiles[pointer.active] : undefined
	const multi = pointer.allow_multi_profile
	let effective: {
		policyDigest?: string
		blueprintDigest?: string
		error?: string
	} = {}
	if (multi) {
		try {
			const composed = compositionTarget(root, pointer, lock)
			effective = {
				policyDigest: composed.target.policyDigest,
				blueprintDigest: composed.target.blueprintDigest
			}
		} catch (error) {
			effective = { error: safeError(error).code }
		}
	}
	const activeSelection = multi
		? pointer.active_profiles ?? []
		: pointer.active
			? [pointer.active]
			: []
	const warnings = modeWarnings([
		join(root, '.pi/manifold/project.json'),
		join(root, '.pi/manifold/lock.json'),
		...activeSelection
			.filter((id) => pointer.profiles[id]?.mode === 'clone')
			.map((id) => join(root, '.pi/manifold/profiles/' + id + '.json'))
	])
	return {
		ok: true,
		command: 'status',
		mode: 'profile',
		projectId: pointer.projectId,
		active: pointer.active,
		allowMultiProfile: multi,
		activeProfiles: activeSelection,
		profiles,
		...(multi && effective.policyDigest !== undefined
			? { policyDigest: effective.policyDigest }
			: {}),
		...(multi && effective.blueprintDigest !== undefined
			? { blueprintDigest: effective.blueprintDigest }
			: {}),
		...(multi && effective.error ? { compositionError: effective.error } : {}),
		db: dbStatus(
			root,
			metadata,
			pointer.projectId,
			multi ? effective.policyDigest : activeStatus?.policyDigest,
			multi ? effective.blueprintDigest : activeStatus?.blueprintDigest
		),
		...runtimeStatus(journal, operator, cache),
		trackedModeWarnings: warnings
	}
}
