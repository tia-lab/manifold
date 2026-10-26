import { requireThat } from './errors.ts'
import type { TeamMember, TeamState, Topology } from './types/org.ts'
import { effectiveTopology } from './teams-blueprint.ts'

const LIFECYCLE: Record<TeamState, TeamState[]> = {
	proposed: ['forming'],
	forming: ['active'],
	active: ['draining'],
	draining: ['retired'],
	retired: ['archived'],
	archived: []
}
export function assertTeamTransition(from: TeamState, to: TeamState): void {
	requireThat(
		LIFECYCLE[from].includes(to),
		'CONFLICT',
		'Illegal team transition ' + from + ' -> ' + to + '.'
	)
}
export function activeMembers(members: TeamMember[]): TeamMember[] {
	return members.filter((member) => member.leftAt === null)
}
export function leadMember(members: TeamMember[]): TeamMember {
	const active = activeMembers(members)
	requireThat(active.length, 'CONFLICT', 'Team has no active member.')
	return active[0]
}
export function roleOf(
	members: TeamMember[],
	agent: string
): string | undefined {
	return activeMembers(members).find((member) => member.agent === agent)?.role
}
export function converger(topology: Topology): string | undefined {
	return topology.convergerRole
}
export function roundsFor(topology: Topology, cap: number): number {
	return Math.min(topology.rounds ?? cap, cap)
}
export interface TopologyGuard {
	topology: Topology
	members: TeamMember[]
	actor: string
	reportCount: number
	capRounds: number
}
export function assertReportAllowed(guard: TopologyGuard): void {
	const topology = effectiveTopology(guard.topology, 'reported', 'assigned')
	const member = activeMembers(guard.members).find(
		(candidate) => candidate.agent === guard.actor
	)
	requireThat(
		member,
		'DENIED',
		'Only a current team member may report this assignment.'
	)
	if (topology.mode === 'sequential' || topology.mode === 'relay') {
		const ordered = activeMembers(guard.members)
		requireThat(ordered.length > 0, 'CONFLICT', 'Topology has no active member.')
		const expected = ordered[guard.reportCount % ordered.length]
		requireThat(
			expected.agent === guard.actor,
			'DENIED',
			topology.mode === 'relay'
				? 'Relay successor must carry the predecessor chain.'
				: 'Only the current pipeline holder may report.'
		)
		return
	}
	if (
		topology.mode === 'mesh' &&
		guard.reportCount >= roundsFor(topology, guard.capRounds)
	) {
		requireThat(
			member.role === topology.convergerRole,
			'DENIED',
			'Mesh round cap requires the converger decision.'
		)
	}
}
export function assertFinalizeAllowed(guard: TopologyGuard): void {
	const topology = effectiveTopology(guard.topology, 'finalized', 'reported')
	if (
		topology.mode !== 'hub' &&
		!(
			topology.mode === 'mesh' &&
			guard.reportCount >= roundsFor(topology, guard.capRounds)
		)
	)
		return
	const member = activeMembers(guard.members).find(
		(candidate) => candidate.agent === guard.actor
	)
	requireThat(
		member,
		'DENIED',
		'Topology closure requires a current team member.'
	)
	requireThat(
		member.role === topology.convergerRole,
		'DENIED',
		topology.mode === 'hub'
			? 'Hub aggregation is exclusive to the hub role.'
			: 'Mesh round cap requires the converger decision.'
	)
}
export function assertMemberRole(
	members: TeamMember[],
	agent: string,
	role: string
): void {
	const member = activeMembers(members).find(
		(candidate) => candidate.agent === agent
	)
	requireThat(member, 'DENIED', 'Agent is not an active team member.')
	requireThat(
		member.role === role,
		'DENIED',
		'Agent role does not match the team binding.'
	)
}
