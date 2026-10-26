import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative } from 'node:path'
import { ManifoldError, requireThat } from '../errors.ts'
import { safePath, validatePolicy } from '../policy.ts'
import { validateLaunchProfiles } from '../herdr.ts'
import {
	validateTeamsBlueprint,
	validateTeamsBlueprintPolicy
} from '../teams-blueprint.ts'
import type { LaunchProfile, TeamsBlueprint } from '../types/org.ts'
import type { Manifest } from '../types/policy.ts'
import type { PortableLaunchProfile, Profile } from '../types/profile.ts'

export interface ExpandedProfile {
	manifest: Manifest
	teams: TeamsBlueprint | undefined
}

function expandCwd(root: string, id: string, cwd: string): string {
	const target = safePath(root, cwd)
	let resolved: string
	try {
		resolved = realpathSync(target)
		requireThat(
			statSync(resolved).isDirectory(),
			'INVALID_REQUEST',
			'Launch profile ' + id + ' cwd must be a directory.'
		)
	} catch (error) {
		if (error instanceof ManifoldError) throw error
		throw new ManifoldError(
			'INVALID_REQUEST',
			'Launch profile ' + id + ' cwd is not readable.'
		)
	}
	const rel = relative(root, resolved)
	requireThat(
		rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)),
		'INVALID_REQUEST',
		'Launch profile ' + id + ' cwd is outside the canonical project.'
	)
	return resolved
}

function expandLaunchProfiles(
	root: string,
	profiles: Record<string, PortableLaunchProfile>
): Record<string, LaunchProfile> {
	return Object.fromEntries(
		Object.entries(profiles).map(([id, profile]) => [
			id,
			{ ...profile, cwd: expandCwd(root, id, profile.cwd) }
		])
	)
}

function expandManifest(profile: Profile, projectId: string): Manifest {
	try {
		return validatePolicy({
			version: 1,
			projectId,
			humanFacingRole: profile.humanFacingRole,
			roles: profile.roles,
			teams: false,
			teamIds: profile.teamIds,
			agents: profile.agents,
			maxActiveAttempts: profile.maxActiveAttempts,
			connection: profile.connection
		})
	} catch (error) {
		if (error instanceof ManifoldError) throw error
		throw new ManifoldError(
			'INVALID_REQUEST',
			'Compact profile expansion failed.'
		)
	}
}

export function expandProfile(
	profile: Profile,
	projectId: string,
	root: string
): ExpandedProfile {
	const manifest = expandManifest(profile, projectId)
	const input = profile.teams
	if (!input) return { manifest, teams: undefined }
	const teams = validateTeamsBlueprint({
		version: 1,
		templates: input.templates,
		...(input.taskKinds ? { taskKinds: input.taskKinds } : {}),
		...(input.caps ? { caps: input.caps } : {}),
		...(input.permissions ? { permissions: input.permissions } : {}),
		...(input.launchProfiles
			? { launchProfiles: expandLaunchProfiles(root, input.launchProfiles) }
			: {}),
		...(input.deadlines ? { deadlines: input.deadlines } : {})
	})
	validateTeamsBlueprintPolicy(teams, manifest)
	validateLaunchProfiles(root, teams)
	return { manifest, teams }
}
