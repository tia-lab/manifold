import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { requireThat, safeError } from '../../errors.ts';
import { digest, loadPolicy, projectRoot } from '../../policy.ts';
import { teamsBlueprintDigest } from '../../teams-blueprint.ts';
import type { ProfileLock } from '../index.ts';
import { cacheBytes, profileCachePath, readCachedProfile, sha256Hex } from '../cache.ts';
import { expandProfile } from '../expand.ts';
import { readOperatorLock } from '../lock.ts';
import { trackedModeWarning } from '../paths.ts';
import { readJournal } from './journal.ts';
import { parseProfile } from './shared.ts';
import type { PointerEntry, ProfileCommandResult } from './shared.ts';
import { forkPath, readDbMetadata, readFork, readLock, readPointer } from './state.ts';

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
		if (entry.mode === 'fork') {
			const bytes = readFork(root, name)
			const expanded = expandProfile(parseProfile(bytes), projectId, root)
			return {
				mode: 'clone',
				clonePath: forkPath(root, name),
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
				'; run /manifold-profile update ' +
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
		return { mode: entry.mode === 'fork' ? 'clone' : 'use', error: safeError(error).code }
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

export function statusCommand(
	rootInput: string,
	name?: string
): ProfileCommandResult {
	const root = projectRoot(rootInput)
	const pointer = readPointer(root)
	const lock = readLock(root)
	const journal = readJournal(root)
	const metadata = readDbMetadata(root)
	const operator = readOperatorLock(root)
	const cache = cacheBytes(root)
	const legacyFiles = {
		config: existsSync(join(root, '.pi/manifold/config.json')),
		teams: existsSync(join(root, '.pi/manifold/teams.json'))
	}
	if (!pointer) {
		let projectId: string | null = null
		if (legacyFiles.config) projectId = loadPolicy(root).projectId
		return {
			ok: true,
			command: 'status',
			mode: 'legacy',
			projectId,
			active: null,
			profiles: {},
			db: metadata
				? {
						present: true,
						project: metadata.project,
						root: metadata.root,
						policy: metadata.policy,
						blueprint: metadata.blueprint,
						counts: dbCounts(root)
					}
				: { present: false },
			journal: journal
				? {
						present: true,
						operation: journal.operation,
						phase: journal.phase,
						affectsActive: journal.affectsActive,
						recover: '/manifold-profile recover'
					}
				: { present: false },
			lock: operator
				? {
						pid: operator.pid,
						command: operator.command,
						startedAt: operator.startedAt
					}
				: null,
			cacheBytes: cache,
			legacyFiles,
			trackedModeWarnings: []
		}
	}
	if (name !== undefined)
		requireThat(
			pointer.profiles[name],
			'INVALID_REQUEST',
			'Unknown profile ' + name + '.'
		)
	const selected =
		name === undefined
			? Object.entries(pointer.profiles)
			: [[name, pointer.profiles[name]] as const]
	const profiles: Record<string, ProfileStatus> = {}
	for (const [id, entry] of selected)
		profiles[id] = profileStatus(root, pointer.projectId, id, entry, lock)
	const activeStatus = pointer.active ? profiles[pointer.active] : undefined
	const warnings = [
		'.pi/manifold/project.json',
		'.pi/manifold/lock.json',
		...(pointer.active && pointer.profiles[pointer.active]?.mode === 'fork'
			? ['.pi/manifold/fork/' + pointer.active + '.json']
			: [])
	]
		.map((path) => trackedModeWarning(join(root, path)))
		.filter((warning): warning is { path: string; mode: number } =>
			Boolean(warning)
		)
	return {
		ok: true,
		command: 'status',
		mode: 'profile',
		projectId: pointer.projectId,
		active: pointer.active,
		profiles,
		db: metadata
			? {
					present: true,
					project: metadata.project,
					root: metadata.root,
					policy: metadata.policy,
					blueprint: metadata.blueprint,
					projectMatch: metadata.project === pointer.projectId,
					rootMatch: metadata.root === root,
					policyMatch:
						activeStatus?.policyDigest !== undefined
							? metadata.policy === activeStatus.policyDigest
							: null,
					blueprintMatch:
						activeStatus?.blueprintDigest !== undefined
							? metadata.blueprint === activeStatus.blueprintDigest
							: null,
					counts: dbCounts(root)
				}
			: { present: false },
		journal: journal
			? {
					present: true,
					operation: journal.operation,
					phase: journal.phase,
					affectsActive: journal.affectsActive,
					recover: '/manifold-profile recover'
				}
			: { present: false },
		lock: operator
			? {
					pid: operator.pid,
					command: operator.command,
					startedAt: operator.startedAt
				}
			: null,
		cacheBytes: cache,
		legacyFiles,
		trackedModeWarnings: warnings
	}
}
