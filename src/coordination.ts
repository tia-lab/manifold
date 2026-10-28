import { requireThat } from './errors.ts'
import { findAgent } from './policy.ts'
import type { Manifest } from './types/policy.ts'
import type {
	AssignmentState,
	AwaitedPhase,
	TeamsBlueprint,
	CoordinationSignal,
	Deadlines,
	MemberInput,
	ResolvedTemplate,
	Task,
	TaskState,
	Team,
	TeamState
} from './types/org.ts'
import { DEFAULT_DEADLINES } from './types/org.ts'
import { activeMembers, converger } from './teams.ts'
import { resolveTemplate, taskTemplate } from './teams-blueprint.ts'

export const ACTIVE_ASSIGNMENT_STATES: AssignmentState[] = [
	'assigned',
	'reported',
	'finalized',
	'completion_sent'
]
export const TERMINAL_ASSIGNMENT_STATES: AssignmentState[] = [
	'completed',
	'failed',
	'cancelled'
]
export const isActiveAssignment = (state: AssignmentState): boolean =>
	ACTIVE_ASSIGNMENT_STATES.includes(state)
export const isTerminalAssignment = (state: AssignmentState): boolean =>
	TERMINAL_ASSIGNMENT_STATES.includes(state)

export interface Queryable {
	get(sql: string, ...args: Array<string | number>): unknown
}
export interface ReconcileBoundary {
	liveAttempts: number
	teams: number
	activeAssignments: number
	safe: boolean
}
export function reconcileBoundary(database: Queryable): ReconcileBoundary {
	const count = (sql: string, ...args: Array<string | number>) =>
		Number((database.get(sql, ...args) as { n?: number } | undefined)?.n ?? 0)
	const liveAttempts = count(
		'SELECT COUNT(*) AS n FROM attempts WHERE ended_at IS NULL'
	)
	const teams = count('SELECT COUNT(*) AS n FROM teams')
	const activeAssignments = count(
		"SELECT COUNT(*) AS n FROM assignments WHERE state IN ('assigned','reported','finalized','completion_sent')"
	)
	return { liveAttempts, teams, activeAssignments, safe: liveAttempts === 0 }
}

export function validateTeamMembers(
	template: ResolvedTemplate,
	members: MemberInput[],
	policy: Manifest,
	maxMembers: number
): void {
	requireThat(
		members.length >= template.bounds.minMembers,
		'INVALID_REQUEST',
		'Too few team members for the template.'
	)
	// Headroom: a role may grow to maxCount and the team to the template ceiling.
	const slotCeiling = template.memberSlots.reduce((sum, slot) => sum + (slot.maxCount ?? slot.count), 0)
	requireThat(
		members.length <= Math.min(template.bounds.maxMembers, maxMembers, slotCeiling),
		'LIMIT',
		'Too many team members.'
	)
	const slots = new Map(
		template.memberSlots.map((slot) => [slot.role, slot.maxCount ?? slot.count])
	)
	const counts = new Map<string, number>()
	const seen = new Set<string>()
	for (const member of members) {
		requireThat(
			!seen.has(member.agent),
			'INVALID_REQUEST',
			'Duplicate team member.'
		)
		seen.add(member.agent)
		const agent = findAgent(policy, member.agent)
		requireThat(
			agent.role === member.role,
			'INVALID_REQUEST',
			'Member role must match the manifest agent role.'
		)
		const limit = slots.get(member.role)
		requireThat(
			limit !== undefined,
			'INVALID_REQUEST',
			'Member role is not a template slot.'
		)
		const next = (counts.get(member.role) ?? 0) + 1
		requireThat(next <= limit, 'LIMIT', 'Template role slot is full.')
		counts.set(member.role, next)
	}
}
export interface ScaleAction {
	kind: 'add' | 'remove'
	member?: MemberInput
	agent?: string
}
export function validateScale(
	team: Team,
	template: ResolvedTemplate,
	action: ScaleAction,
	policy: Manifest,
	maxMembers: number
): MemberInput[] {
	requireThat(
		team.state === 'active',
		'CONFLICT',
		'Only an active team can scale.'
	)
	const members = activeMembers(team.members)
	if (action.kind === 'add') {
		requireThat(
			action.member,
			'INVALID_REQUEST',
			'team.scale add requires a member.'
		)
		const combined = [
			...members.map((member) => ({
				agent: member.agent,
				role: member.role,
				profile: member.profile ?? undefined
			})),
			action.member
		]
		validateTeamMembers(template, combined, policy, maxMembers)
		return combined
	}
	requireThat(
		action.agent,
		'INVALID_REQUEST',
		'team.scale remove requires an agent.'
	)
	const target = members.find((member) => member.agent === action.agent)
	requireThat(target, 'DENIED', 'Agent is not an active team member.')
	requireThat(
		members.length - 1 >= template.bounds.minMembers,
		'CONFLICT',
		'Removing this member would violate the template minimum.'
	)
	// The stored team topology governs, not the template: removing the last member
	// holding the converger role would leave the team unable to finalize work.
	const remaining = members.filter((member) => member.agent !== action.agent)
	// Every topology that can demand a converger counts: the team's own and each phase's,
	// since a phase-level hub/mesh decision needs its own role present.
	const convergerRoles = new Set<string>()
	for (const topology of [team.topology, ...Object.values(team.topology.phases ?? {})]) {
		// Only hub/mesh decisions demand a converger; a declared role on a sequential or
		// relay topology has no finalize authority and must not block a removal.
		if (topology.mode !== 'hub' && topology.mode !== 'mesh') continue
		const role = converger(topology)
		if (role) convergerRoles.add(role)
	}
	for (const role of convergerRoles)
		if (members.some((member) => member.role === role) && !remaining.some((member) => member.role === role))
			requireThat(false, 'CONFLICT',
				'Cannot remove the last ' + role + ' member; the team could no longer finalize.')
	return remaining
		.map((member) => ({
			agent: member.agent,
			role: member.role,
			profile: member.profile ?? undefined
		}))
}
export function dispatchTemplate(
	teamsBlueprint: TeamsBlueprint,
	team: Team,
	kind: string
): ResolvedTemplate {
	requireThat(
		team.state === 'active',
		'DENIED',
		'Only an active team accepts assignments.'
	)
	const taskKind = teamsBlueprint.taskKinds[kind]
	requireThat(
		taskKind,
		'INVALID_REQUEST',
		'Task kind is not declared in the owner blueprint.'
	)
	requireThat(
		taskKind.template === team.template,
		'DENIED',
		'Team template does not accept this task kind.'
	)
	const template = resolveTemplate(teamsBlueprint, taskKind.template)
	requireThat(
		template.acceptedTaskKinds.includes(kind),
		'DENIED',
		'Template does not accept this task kind.'
	)
	return template
}
export type ScaleSignal = {
	queueDepth: number
	utilization: number
	waitMs: number
}
export function allowedTeamStates(): TeamState[] {
	return ['active', 'draining']
}

export interface TeamMatch {
	team: Team
	template: ResolvedTemplate
	activeAssignments: number
	capacity: boolean
}
export interface DispatchSelection {
	reusable: TeamMatch[]
	draining: TeamMatch[]
	atCapacity: TeamMatch[]
}
export function matchTeams(
	teamsBlueprint: TeamsBlueprint,
	task: Task,
	teams: Team[],
	active: ReadonlyMap<string, number>
): TeamMatch[] {
	const template = taskTemplate(teamsBlueprint, task.kind)
	return teams
		.filter(
			(team) =>
				(team.state === 'active' || team.state === 'draining') &&
				team.template === template.id
		)
		.map((team) => {
			const count = active.get(team.id) ?? 0
			return {
				team,
				template,
				activeAssignments: count,
				capacity: count < template.bounds.maxConcurrentAssignments
			}
		})
		.sort(
			(a, b) =>
				a.activeAssignments - b.activeAssignments ||
				(a.team.id < b.team.id ? -1 : 1)
		)
}
export function selectDispatchTeam(matches: TeamMatch[]): DispatchSelection {
	const active = matches.filter((match) => match.team.state === 'active')
	return {
		reusable: active.filter((match) => match.capacity),
		draining: matches.filter((match) => match.team.state === 'draining'),
		atCapacity: active.filter((match) => !match.capacity)
	}
}
export function dependenciesDone(
	deps: string[],
	stateOf: (id: string) => TaskState | undefined
): boolean {
	return deps.every((dep) => stateOf(dep) === 'done')
}
export function coordinationSignal(
	readyTasks: number,
	activeAssignments: number,
	teamActiveAssignments = 0,
	teamMembers = 0
): CoordinationSignal {
	return { readyTasks, activeAssignments, teamActiveAssignments, teamMembers }
}
export function resolveDeadlines(teamsBlueprint?: TeamsBlueprint): Deadlines {
	return teamsBlueprint?.deadlines ?? DEFAULT_DEADLINES
}
export function expectationDeadline(
	deadlines: Deadlines,
	phase: AwaitedPhase,
	createdAt: number,
	override?: number
): number {
	const base = phase === 'reported'
		? deadlines.reportedMs
		: phase === 'finalized'
			? deadlines.finalizedMs
			: deadlines.completionSentMs
	return createdAt + (override ?? base)
}
