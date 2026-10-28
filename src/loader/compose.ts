import { requireThat } from '../errors.ts'
import { validateLaunchProfiles } from '../herdr.ts'
import { digest, validatePolicy } from '../policy.ts'
import {
	validateTeamsBlueprint,
	validateTeamsBlueprintPolicy
} from '../teams-blueprint.ts'
import type { TeamsBlueprint } from '../types/org.ts'
import type { Manifest } from '../types/policy.ts'
import type { ExpandedProfile } from './expand.ts'
import type { ProfilePointer } from './index.ts'

export interface CompositionInput {
	name: string
	sourceDigest: string
	manifest: Manifest
	teams: TeamsBlueprint | undefined
}

function same(left: unknown, right: unknown): boolean {
	return digest(left) === digest(right)
}

function mergeRecord<T>(
	target: Record<string, T>,
	source: Record<string, T> | undefined,
	label: string
): void {
	for (const [id, value] of Object.entries(source ?? {})) {
		requireThat(
			!Object.hasOwn(target, id) || same(target[id], value),
			'CONFLICT',
			'Selected profiles conflict on ' + label + ' ' + id + '.'
		)
		// defineProperty keeps ids such as constructor/__proto__ as own entries
		// instead of reading or overwriting Object.prototype members.
		Object.defineProperty(target, id, {
			value,
			enumerable: true,
			configurable: true,
			writable: true
		})
	}
}

function composeTeams(
	inputs: CompositionInput[],
	manifest: Manifest,
	root: string
): TeamsBlueprint | undefined {
	const defined = inputs.filter((input) => input.teams)
	requireThat(
		defined.length === 0 || defined.length === inputs.length,
		'CONFLICT',
		'Selected profiles must agree on whether they define teams.'
	)
	if (defined.length === 0) return undefined
	const primary = inputs[0].teams
	requireThat(primary, 'CONFLICT', 'Selected profiles must define teams.')
	const templates: TeamsBlueprint['templates'] = {}
	const taskKinds: TeamsBlueprint['taskKinds'] = {}
	const permissions: TeamsBlueprint['permissions'] = {}
	const launchProfiles: NonNullable<TeamsBlueprint['launchProfiles']> = {}
	for (const input of inputs) {
		const teams = input.teams
		requireThat(teams, 'CONFLICT', 'Selected profiles must define teams.')
		mergeRecord(templates, teams.templates, 'template')
		mergeRecord(taskKinds, teams.taskKinds, 'task kind')
		mergeRecord(permissions, teams.permissions, 'permission')
		mergeRecord(launchProfiles, teams.launchProfiles, 'launch profile')
	}
	const teams = validateTeamsBlueprint({
		version: 1,
		templates,
		taskKinds,
		caps: primary.caps,
		permissions,
		...(Object.keys(launchProfiles).length ? { launchProfiles } : {}),
		...(primary.deadlines ? { deadlines: primary.deadlines } : {})
	})
	validateTeamsBlueprintPolicy(teams, manifest)
	validateLaunchProfiles(root, teams)
	return teams
}

export function composeExpanded(
	inputs: CompositionInput[],
	root: string
): ExpandedProfile {
	requireThat(inputs.length > 0, 'INVALID_REQUEST', 'At least one profile must be selected.')
	const primary = inputs[0]
	const roles: Manifest['roles'] = {}
	const agents = new Map<string, Manifest['agents'][number]>()
	const teamIds: string[] = []
	for (const input of inputs) {
		requireThat(
			input.manifest.humanFacingRole === primary.manifest.humanFacingRole,
			'CONFLICT',
			'Selected profiles conflict on the human-facing role.'
		)
		requireThat(
			same(input.manifest.connection, primary.manifest.connection),
			'CONFLICT',
			'Selected profiles conflict on the connection.'
		)
		mergeRecord(roles, input.manifest.roles, 'role')
		for (const agent of input.manifest.agents) {
			const existing = agents.get(agent.id)
			requireThat(
				existing === undefined || same(existing, agent),
				'CONFLICT',
				'Selected profiles conflict on agent ' + agent.id + '.'
			)
			agents.set(agent.id, agent)
		}
		for (const team of input.manifest.teamIds)
			if (!teamIds.includes(team)) teamIds.push(team)
	}
	const issueInputs = inputs.filter((input) => input.manifest.issue)
	requireThat(
		issueInputs.length === 0 || issueInputs.length === inputs.length,
		'CONFLICT',
		'Selected profiles must agree on whether they define an issue block.'
	)
	for (const input of issueInputs)
		requireThat(same(input.manifest.issue, primary.manifest.issue), 'CONFLICT',
			'Selected profiles conflict on the issue block.')
	const mergedAgents = [...agents.values()]
	requireThat(
		mergedAgents.filter((agent) => agent.role === primary.manifest.humanFacingRole).length <= 1,
		'CONFLICT',
		'Selected profiles declare more than one human-facing agent.'
	)
	const manifest = validatePolicy({
		version: 1,
		projectId: primary.manifest.projectId,
		humanFacingRole: primary.manifest.humanFacingRole,
		roles,
		teamIds,
		agents: mergedAgents,
		connection: primary.manifest.connection,
		...(primary.manifest.issue ? { issue: primary.manifest.issue } : {})
	})
	return { manifest, teams: composeTeams(inputs, manifest, root) }
}

export function compositionSourceDigest(
	inputs: Array<{ name: string; sourceDigest: string }>
): string {
	return digest(inputs.map((input) => [input.name, input.sourceDigest]))
}

export function selectedNames(pointer: ProfilePointer): string[] | null {
	return pointer.allow_multi_profile ? pointer.active_profiles ?? [] : null
}

// Lead decision: composition refuses the reserved __proto__ definition id before
// Zod normalization can drop it. Default-off parsing keeps its existing behavior.
export function assertCompositionSafeProfile(value: unknown, name: string): void {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return
	const profile = value as Record<string, unknown>
	const teams =
		profile.teams && typeof profile.teams === 'object' && !Array.isArray(profile.teams)
			? (profile.teams as Record<string, unknown>)
			: undefined
	const records: Array<[unknown, string]> = [
		[profile.roles, 'role'],
		[teams?.templates, 'template'],
		[teams?.taskKinds, 'task kind'],
		[teams?.permissions, 'permission'],
		[teams?.launchProfiles, 'launch profile']
	]
	for (const [record, label] of records) {
		if (!record || typeof record !== 'object' || Array.isArray(record)) continue
		requireThat(
			!Object.hasOwn(record, '__proto__'),
			'INVALID_REQUEST',
			'Selected profile ' + name + ' uses the reserved __proto__ ' + label + ' id.'
		)
	}
}
