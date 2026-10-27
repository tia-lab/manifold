import { randomUUID } from 'node:crypto'
import { requireThat } from '../../errors.ts'
import { assertTeamTransition } from '../../teams.ts'
import { resolveTemplate } from '../../teams-blueprint.ts'
import type { MemberInput } from '../../types/org.ts'
import type { Request } from '../../types/protocol.ts'
import type { OrgCore } from './core.ts'

type Compose = Extract<Request, { op: 'team.compose' }>
const ACTIVE_STATES = "('proposed','forming','active','draining')"

// Slot demand: declared counts first, then any per-role headroom (maxCount) until
// the requested size is reached. No implicit role invention.
export function slotDemand(slots: Array<{ role: string; count: number; maxCount?: number }>, size: number):
  Array<{ role: string }> {
  const demand: Array<{ role: string }> = []
  // Declared counts first, trimmed to the requested size: the contract default size
  // is the slot *count*, which can be smaller than the sum of counts.
  for (const slot of slots)
    for (let i = 0; i < slot.count && demand.length < size; i += 1) demand.push({ role: slot.role })
  let progressed = true
  while (demand.length < size && progressed) {
    progressed = false
    for (const slot of slots) {
      const expansion = Math.max(1, slot.maxCount ?? slot.count)
      const used = demand.filter(entry => entry.role === slot.role).length
      if (used < expansion && demand.length < size) { demand.push({ role: slot.role }); progressed = true }
    }
  }
  requireThat(demand.length === size, 'LIMIT', 'Template member cap already reached.')
  return demand
}

export function composeTeam(host: OrgCore, actor: string, request: Compose) {
  return host.mutate(actor, request, () => host.requireCompose(actor, request.template), () => {
    const template = resolveTemplate(host.teamsBlueprint!, request.template)
    const caps = host.teamsBlueprint!.caps
    const slotMax = template.memberSlots.reduce(
      (total, slot) => total + (slot.maxCount ?? slot.count), 0)
    const effectiveMax = Math.min(template.bounds.maxMembers, caps.maxMembersPerTeam, slotMax)
    const defaultSize = Math.max(template.bounds.minMembers, template.memberSlots.length)
    const size = request.size ?? defaultSize
    requireThat(size >= template.bounds.minMembers && size <= effectiveMax, 'INVALID_REQUEST',
      'Compose size is outside the template capacity.')

    // Topology: an explicit override needs declared compose.topologies; otherwise the
    // template topology applies unchanged.
    const permission = host.teamsBlueprint!.permissions[host.agentRole(actor)]
    const topology = request.topology ?? template.topology
    if (request.topology && topology.mode !== template.topology.mode)
      requireThat(Boolean(permission?.compose?.topologies?.includes(topology.mode)), 'DENIED',
        'Role cannot compose with topology ' + topology.mode + '.')

    // Authoritative topology rules are identical to the template path.
    const demand = slotDemand(template.memberSlots, size)
    const convergerRole = topology.mode === 'hub' || topology.mode === 'mesh' ? topology.convergerRole : undefined
    // Authority is the compose permission, not a role name: the converger is a topology
    // slot filled from the pool. Finalize still requires the assigner to be a current
    // member holding the converger role, so a non-converger composer cannot finalize.
    if (convergerRole)
      requireThat(demand.some(entry => entry.role === convergerRole), 'INVALID_REQUEST',
        'Template has no slot for the converger role.')

    // Pool: declared agents only. Membership does not exhaust a seat: an agent may
    // belong to several teams (the PM layout relies on it). Only agents reserved by an
    // open creation intent, and — when launching — agents already running, are excluded.
    // One live session per agent is enforced by the unique index on attempts.
    const live = new Set<string>(request.launch
      ? host.database.all('SELECT agent FROM attempts WHERE ended_at IS NULL').map((row: any) => String(row.agent))
      : [])
    const reserved = new Set<string>()
    for (const row of host.database.all("SELECT members_json FROM creation_intents WHERE state IN ('proposed','launch_requested')")) {
      try {
        for (const member of JSON.parse(String(row.members_json)) as MemberInput[]) reserved.add(member.agent)
      } catch { throw new Error('STORAGE_UNAVAILABLE: corrupt creation intent') }
    }
    const chosen: MemberInput[] = []
    // Prefer an agent that is in no team yet; share an already-committed agent only when
    // the pool has no free seat. Distribution stays predictable, and layouts that
    // deliberately share specialists (PM teams) still work.
    const membership = new Map<string, number>()
    for (const row of host.database.all('SELECT agent, COUNT(*) AS n FROM team_members WHERE left_at IS NULL AND team IN ' +
      "(SELECT id FROM teams WHERE state IN " + ACTIVE_STATES + ') GROUP BY agent'))
      membership.set(String(row.agent), Number(row.n))
    const take = (role: string): MemberInput => {
      const candidate = host.policy.agents.filter(agent => agent.role === role
        && !live.has(agent.id) && !reserved.has(agent.id)
        && !chosen.some(entry => entry.agent === agent.id))
        .sort((a, b) => (membership.get(a.id) ?? 0) - (membership.get(b.id) ?? 0))[0]
      requireThat(candidate, 'LIMIT', 'No available agent fills template role ' + role + '.')
      const profile = template.memberSlots.find(slot => slot.role === role)?.profile
      return { agent: candidate!.id, role, ...(profile ? { profile } : {}) }
    }
    // Pure pool allocation: the composer is a member only if the pool selects it.
    // That keeps membership predictable and never injects the (possibly bound) composer
    // into a slot the caller did not ask for.
    for (const entry of demand) chosen.push(take(entry.role))

    // Attempt projection: live sessions, launch rows still in flight (including a
    // launched row that has not bound yet) and the new seats this compose would start.
    if (request.launch) {
      const liveAgents = new Set(host.database.all('SELECT agent FROM attempts WHERE ended_at IS NULL')
        .map((row: any) => String(row.agent)))
      const pending = Number(host.database.get("SELECT COUNT(*) AS n FROM launches WHERE state IN ('requested','launching')")!.n)
        + Number(host.database.get("SELECT COUNT(*) AS n FROM launches WHERE state='launched' AND agent NOT IN (SELECT agent FROM attempts WHERE ended_at IS NULL)")!.n)
      const newSeats = chosen.filter(member => !liveAgents.has(member.agent)).length
      const reserve = host.agentRole(actor) === host.policy.humanFacingRole ? host.limits.reservedAttempts : 0
      requireThat(liveAgents.size + pending + newSeats <= host.limits.maxActiveAttempts + reserve, 'LIMIT',
        'Active-attempt limit reached; ' + (liveAgents.size + pending) + ' seat(s) already committed.')
    }

    // Per-owner quota sits under the global team cap.
    // The quota bounds delegates, not the single human-facing authority, which stays
    // under the global team cap.
    if (host.agentRole(actor) !== host.policy.humanFacingRole) {
      const owned = Number(host.database.get(
        'SELECT COUNT(*) AS n FROM teams WHERE created_by=? AND state IN ' + ACTIVE_STATES, actor)!.n)
      requireThat(owned < caps.maxTeamsPerOwner, 'LIMIT',
        'Per-owner team quota reached (' + owned + '/' + caps.maxTeamsPerOwner + ').')
    }
    const active = Number(host.database.get('SELECT COUNT(*) AS n FROM teams WHERE state IN ' + ACTIVE_STATES)!.n)
    requireThat(active < caps.maxTeams, 'LIMIT', 'Team cap reached.')

    const id = randomUUID(), now = Date.now()
    const name = request.name ?? request.template + '-' + id.slice(0, 8)
    requireThat(!host.database.get('SELECT id FROM teams WHERE lower(name)=lower(?)', name), 'CONFLICT',
      'Team name is already used.')
    host.database.run(
      'INSERT INTO teams(id,template,name,topology_json,state,blueprint_digest,created_by,created_at) VALUES(?,?,?,?,?,?,?,?)',
      id, request.template, name, JSON.stringify(topology), 'forming', host.hash, actor, now)
    for (const member of chosen)
      host.database.run('INSERT INTO team_members(team,agent,role,profile,joined_at) VALUES(?,?,?,?,?)',
        id, member.agent, member.role, member.profile ?? null, now)
    assertTeamTransition('forming', 'active')
    host.database.run('UPDATE teams SET state=? WHERE id=?', 'active', id)
    const team = host.team(id)
    const recorded = host.launchService.recordCreate(actor, team, request.template, chosen, request.launch)
    host.history(id, 'created', request.reason, actor, request)
    return {
      accepted: true as const, op: 'team.compose' as const, id, team,
      intent: recorded.intent, ...(recorded.launches.length ? { launches: recorded.launches } : {})}
  })
}
