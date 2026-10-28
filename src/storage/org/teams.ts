import { resolveTemplate } from '../../teams-blueprint.ts'
import { ManifoldError, requireThat } from '../../errors.ts'
import { digest } from '../../policy.ts'
import type { Team } from '../../types/org.ts'
import { assertTeamTransition } from '../../teams.ts'
import { validateScale } from '../../coordination.ts'
import { seatAgents } from '../seats.ts'
import { closeTeamRoom, openTeamRoom } from '../rooms.ts'
import type { OrgMutationResult, Request } from '../../types/protocol.ts'
import { OrgMutationResultSchema } from '../../types/protocol.ts'
import type { MemberReleasePlan, TerminationPlan } from '../terminate.ts'
import type { OrgCore } from './core.ts'
import { ACTIVE } from './core.ts'

type ScaleTeam = Extract<Request, { op: 'team.scale' }>
type AnyTeam = {
  accepted: true
  op: 'team.drain' | 'team.retire' | 'team.archive'
  id: string
  team: Team}

function replayResult(host: OrgCore, actor: string, request: { requestId: string }): OrgMutationResult | undefined {
  const row = host.database.get('SELECT digest,result FROM org_operations WHERE actor=? AND request_id=?',
    actor, request.requestId) as { digest?: string; result?: string } | undefined
  if (!row) return undefined
  requireThat(typeof row.digest === 'string' && typeof row.result === 'string',
    'STORAGE_UNAVAILABLE', 'Invalid organization receipt; preserve history.')
  requireThat(row.digest === digest(request), 'CONFLICT', 'Request ID already has different canonical input.')
  try { return host.parse(OrgMutationResultSchema, JSON.parse(row.result)) } catch {
    throw new ManifoldError('STORAGE_UNAVAILABLE', 'Corrupt organization result; preserve history.') }
}

export function scaleTeam(host: OrgCore, actor: string, request: ScaleTeam) {
  requireThat(Boolean(request.add) !== Boolean(request.remove), 'INVALID_REQUEST', 'team.scale requires exactly one add or remove.')
  requireThat(!(request.remove && request.launch), 'INVALID_REQUEST', 'team.scale launch applies only to an added member.')
  return request.remove ? releaseMember(host, actor, request) : addMember(host, actor, request)
}

function addMember(host: OrgCore, actor: string, request: ScaleTeam) {
  return host.mutate(actor, request, () => host.requireScale(actor, host.team(request.team)), () => {
      const team = host.team(request.team)
      // Scale is refused while a release is genuinely in flight; an expired lease is
      // adoptable, so it must not deadlock the team forever.
      requireThat(!host.database.get(
        "SELECT pane FROM provisioned_panes WHERE team=? AND release_state='planned' AND closed_at IS NULL" +
        ' AND release_lease_until > ? LIMIT 1', team.id, Date.now()),
        'CONFLICT', 'A member release is in progress; finish or adopt it before scaling.')
      const template = resolveTemplate(host.teamsBlueprint!, team.template)
      const slot = template.memberSlots.find(candidate => candidate.role === request.add!.role)
      const profile = request.add!.profile ?? slot?.profile
      requireThat(!request.launch || Boolean(profile), 'INVALID_REQUEST',
        'Launching member ' + request.add!.agent + ' requires a profile; add profile or declare one for role ' +
        request.add!.role + ' in template ' + team.template + '.')
      const add = request.launch && profile ? { ...request.add!, profile } : request.add!
      validateScale(team, template, { kind: 'add', member: add }, host.policy,
        host.teamsBlueprint!.caps.maxMembersPerTeam)
      const now = Date.now()
      // A live session cannot be scaled into a team: the seat is already occupied.
      requireThat(!host.database.get('SELECT id FROM attempts WHERE agent=? AND ended_at IS NULL', add.agent),
        'CONFLICT', 'Agent has a live attempt and cannot be scaled in.')
      // Growing with a launch spends a seat: preflight it, exactly like compose does.
      if (request.launch) {
        const seats = seatAgents(host.database)
        const newSeats = seats.has(add.agent) ? 0 : 1
        const reserve = host.agentRole(actor) === host.policy.humanFacingRole ? host.limits.reservedAttempts : 0
        requireThat(seats.size + newSeats <= host.limits.maxActiveAttempts + reserve, 'LIMIT',
          'Active-attempt limit reached; ' + seats.size + ' seat(s) already committed.')
      }
      const existing = host.database.get('SELECT role,profile FROM team_members WHERE team=? AND agent=?', team.id, add.agent
      ) as { role: string; profile: string | null } | undefined
      if (existing) {
        requireThat(existing.role === add.role && existing.profile === (add.profile ?? null), 'CONFLICT',
          'A removed member cannot rejoin with a different role or profile.')
        host.database.run('UPDATE team_members SET left_at=NULL WHERE team=? AND agent=?', team.id, add.agent)
      } else host.database.run('INSERT INTO team_members(team,agent,role,profile,joined_at) VALUES(?,?,?,?,?)', team.id,
        add.agent, add.role, add.profile ?? null, now)
      const updated = host.team(team.id)
      const recorded = request.launch
        ? host.launchService.recordScale(actor, updated, team.template, add, true)
        : undefined
      host.history(team.id, 'scale_add', request.reason, actor, request)
      return {
        accepted: true, op: 'team.scale' as const, id: team.id, team: updated,
        ...(recorded ? { intent: recorded.intent } : {}), ...(recorded?.launches.length ? { launches: recorded.launches } : {})}
    }) as AnyTeam
}

// Member release is two transactions around external process control: a decision
// transaction that validates and records a durable intent, the close itself, then a
// record transaction that closes the pane, ends the attempt and audits it.
const RELEASE_LEASE_MS = 60_000
function releaseMember(host: OrgCore, actor: string, request: ScaleTeam) {
  const agent = request.remove!
  const decision = host.database.transaction((): { replay: OrgMutationResult } | { plan: MemberReleasePlan; team: string } => {
    host.requireScale(actor, host.team(request.team))
    const replay = replayResult(host, actor, request)
    if (replay) return { replay }
    const team = host.team(request.team)
    const template = resolveTemplate(host.teamsBlueprint!, team.template)
    validateScale(team, template, { kind: 'remove', agent }, host.policy,
      host.teamsBlueprint!.caps.maxMembersPerTeam)
    const active = host.database.get('SELECT id FROM assignments WHERE assignee=? AND state IN ' + ACTIVE, agent)
    requireThat(!active, 'CONFLICT', 'Cannot remove a member with an active assignment.')
    // Lease: a release already in flight for this member must finish (or expire) first.
    // After expiry any authorised actor may adopt it; the record transaction then CASes on
    // the intent it wrote, so a losing concurrent adoption fails closed.
    const inFlight = host.database.get(
      "SELECT release_lease_until FROM provisioned_panes WHERE team=? AND agent=? AND release_state='planned' AND closed_at IS NULL LIMIT 1",
      team.id, agent) as { release_lease_until?: number } | undefined
    const now = Date.now()
    const leaseUntil = Number(inFlight?.release_lease_until ?? 0)
    requireThat(leaseUntil <= now, 'CONFLICT',
      'Member release is in progress; retry after ' + new Date(leaseUntil).toISOString() +
      ' (an expired lease is adopted).')
    // Scale is one-at-a-time per team: a planned release for another member would make
    // pane accounting ambiguous, so add/drain/remove all refuse while its lease is live.
    const otherInFlight = host.database.get(
      "SELECT agent FROM provisioned_panes WHERE team=? AND agent<>? AND release_state='planned'" +
      ' AND closed_at IS NULL AND release_lease_until > ? LIMIT 1', team.id, agent, now)
    requireThat(!otherInFlight, 'CONFLICT',
      'Another member release is in progress on this team; wait for its lease.')
    const plan = host.terminations.planMember(team.id, agent, actor)
    // Keep a previously planned attempt when this request has none: a retry after a crash
    // must still be able to disclose the attempt the lost request planned.
    host.database.run(
      "UPDATE provisioned_panes SET release_requested_at=?,release_actor=?,release_request=?,release_state='planned'," +
      'release_lease_until=?,release_attempt=COALESCE(?,release_attempt) WHERE team=? AND agent=? AND closed_at IS NULL',
      now, actor, request.requestId, now + RELEASE_LEASE_MS, plan.attempt ?? null, team.id, agent)
    return { plan, team: team.id }
  })
  if ('replay' in decision) return decision.replay as AnyTeam
  // External process control runs outside every write transaction. A failed close is
  // reported to the caller, and clearing the intent lets a retry proceed. Anything a
  // partially successful close ended is not re-attributed: W6 covers the unreported
  // crash window only, not a close whose failure the operator already sees.
  try {
    host.terminations.execute(decision.plan)
  } catch (error) {
    host.database.run(
      "UPDATE provisioned_panes SET release_state=NULL,release_actor=NULL,release_request=NULL," +
      'release_requested_at=NULL,release_lease_until=NULL,release_attempt=NULL' +
      " WHERE team=? AND agent=? AND release_state='planned' AND release_request=?",
      decision.team, agent, request.requestId)
    throw error
  }
  // A record refusal must not leave a dead intent holding the lease: clear it outside the
  // record transaction (an in-transaction clear would roll back with it), CASed on our request.
  const clearIntent = () => host.database.run(
    "UPDATE provisioned_panes SET release_state=NULL,release_actor=NULL,release_request=NULL," +
    'release_requested_at=NULL,release_lease_until=NULL,release_attempt=NULL' +
    " WHERE team=? AND agent=? AND release_state='planned' AND release_request=?",
    decision.team, agent, request.requestId)
  try {
  return host.mutate(actor, request, () => host.requireScale(actor, host.team(request.team)), () => {
      const team = host.team(request.team)
      requireThat(team.id === decision.team, 'CONFLICT', 'Member release target changed; nothing recorded.')
      // Revalidate between decision and record: the external close is a window in which
      // new work or a new launch can appear for the same member.
      requireThat(!host.database.get('SELECT id FROM assignments WHERE assignee=? AND state IN ' + ACTIVE, agent),
        'CONFLICT', 'Scale-down candidates changed; nothing is recorded as closed.')
      requireThat(!host.database.get(
        "SELECT id FROM launches WHERE team=? AND agent=? AND state IN ('requested','launching','uncertain')", team.id, agent),
        'CONFLICT', 'Scale-down candidates changed; nothing is recorded as closed.')
      // Re-plan: the pane/tab targets must be unchanged. The attempt is handled by the record:
      // a session that released itself during the close is expected, a new live one is not.
      const current = host.terminations.planMember(team.id, agent, actor)
      requireThat(JSON.stringify(current.target) === JSON.stringify(decision.plan.target), 'CONFLICT',
        'Scale-down candidates changed; nothing is recorded as closed.')
      const closed = host.terminations.recordMemberClosed(actor, request, team.id, agent, decision.plan)
      host.database.run('UPDATE team_members SET left_at=? WHERE team=? AND agent=? AND left_at IS NULL',
        Date.now(), team.id, agent)
      host.history(team.id, 'scale_remove', request.reason + '; closed ' + closed.closedPanes + ' pane(s), ' +
        closed.closedTabs + ' tab(s); attempt ' + (closed.attempt === 'ended' ? 'ended: true'
          : closed.attempt === 'released-by-session' ? 'attempt ended during the close (not recorded by this request)'
          : closed.attempt === 'unverified' ? 'release unverified (the planned attempt ended in a lost window)'
            : 'ended: no live attempt at decision'), actor, request)
      return { accepted: true, op: 'team.scale' as const, id: team.id, team: host.team(team.id)}
    }) as AnyTeam
  } catch (error) {
    clearIntent()
    throw error
  }
}

type RetirePlan = { team: Team; termination: TerminationPlan; nonProvisioned: string[] }

function prepareRetire(host: OrgCore, actor: string, request: Extract<Request, { op: 'team.retire' }>): RetirePlan {
  const team = host.team(request.team)
  assertTeamTransition(team.state, 'retired')
  requireThat(!host.database.get('SELECT id FROM assignments WHERE team=? AND state IN ' + ACTIVE, team.id
    ), 'CONFLICT', 'Retirement requires zero active assignments.')
  host.launchService.assertRetirable(team.id)
  requireThat(!host.database.get(
    'SELECT c.id FROM claims c JOIN assignments a ON a.id=c.assignment WHERE a.team=? AND c.released_at IS NULL LIMIT 1', team.id),
    'CONFLICT', 'Retirement requires all team claims released.')
  const template = resolveTemplate(host.teamsBlueprint!, team.template)
    // Owner-mode templates are retired by the human-facing role or a full-scope delegate,
    // which is the same rule compose applies before it lets anyone create one.
    if (template.retirePolicy.mode === 'owner')
      requireThat(host.isOwner(actor) || host.retireScope(actor) === 'all', 'DENIED',
        'This template requires the owner path to retire.')
  const termination = host.terminations.plan(team.id)
  requireThat(!termination.attempts.some(entry => entry.agent === actor), 'CONFLICT',
    "Refusing to end the caller's own live attempt during retirement; stop this session after handing off.")
  const nonProvisioned = host.database.all(
    'SELECT a.agent FROM attempts a JOIN team_members m ON m.agent=a.agent AND m.team=? AND m.left_at IS NULL ' +
    'WHERE a.ended_at IS NULL AND NOT EXISTS (SELECT 1 FROM provisioned_panes p ' +
    'WHERE p.team=? AND p.agent=a.agent AND p.closed_at IS NULL) ORDER BY a.agent',
    team.id, team.id).map(row => String(row.agent))
  return { team, termination, nonProvisioned }
}

const sameClosureTarget = (a: TerminationPlan, b: TerminationPlan) =>
  a.target.panes.length === b.target.panes.length &&
  a.target.panes.every((pane, index) => pane === b.target.panes[index]) &&
  a.target.tabs.length === b.target.tabs.length &&
  a.target.tabs.every((tab, index) => tab === b.target.tabs[index])

const attemptsSubset = (plan: TerminationPlan, current: TerminationPlan) =>
  current.attempts.every(entry => plan.attempts.some(
    planned => planned.agent === entry.agent && planned.attempt === entry.attempt))

export function simpleTeam(host: OrgCore, actor: string, request: Extract<Request, { op: 'team.drain' | 'team.retire' }>) {
  if (request.op === 'team.drain') {
    return host.mutate(actor, request, () => host.requireRetire(actor, host.team(request.team)), () => {
        const team = host.team(request.team)
        assertTeamTransition(team.state, 'draining')
        requireThat(!host.database.get(
          "SELECT pane FROM provisioned_panes WHERE team=? AND release_state='planned' AND closed_at IS NULL" +
          ' AND release_lease_until > ? LIMIT 1', team.id, Date.now()),
          'CONFLICT', 'A member release is in progress; finish or adopt it before draining.')
        host.database.run('UPDATE teams SET state=?,drained_at=? WHERE id=?', 'draining', Date.now(), team.id)
        host.history(team.id, 'drained', 'explicit drain', actor, request)
        return {
          accepted: true, op: 'team.drain', id: team.id, team: host.team(team.id)}}) as AnyTeam
  }
  // Decision transaction: replay, guards and candidate panes/tabs. No external calls.
  const prepared = host.database.transaction((): { replay: OrgMutationResult } | { plan: RetirePlan } => {
    host.requireRetire(actor, host.team(request.team))
    const replay = replayResult(host, actor, request)
    return replay ? { replay } : { plan: prepareRetire(host, actor, request) }
  })
  if ('replay' in prepared) return prepared.replay as AnyTeam
  const plan = prepared.plan
  // External process control runs between the two write transactions.
  host.terminations.execute(plan.termination)
  // W6 residual (out of scope): a crash after execute and before the record
  // transaction leaves no durable decision plan. A retry can finish the pane
  // closure but cannot honestly reconstruct attempts that ended during the
  // lost execute, so the original operation's attempt audit is undercounted.
  // The fix is a durable retire intent table; it is deliberately not added here.
  // Record transaction: revalidate current facts, then record closure and receipt.
  return host.mutate(actor, request, () => host.requireRetire(actor, host.team(request.team)), () => {
      const current = prepareRetire(host, actor, request)
      requireThat(sameClosureTarget(plan.termination, current.termination) &&
        attemptsSubset(plan.termination, current.termination), 'CONFLICT',
        'Termination candidates changed; nothing is recorded as closed.')
      host.database.run('UPDATE teams SET state=?,retired_at=? WHERE id=?', 'retired', Date.now(), current.team.id)
      closeTeamRoom(host.database, current.team.id)
      // Audit from the decision plan: attempts that ended during execute are still ours to account for.
      const closed = host.terminations.recordClosed(actor, request, current.team.id, plan.termination)
      const gap = current.nonProvisioned.length
        ? '; non-provisioned live attempt(s) left running: ' + current.nonProvisioned.join(',')
        : ''
      host.history(current.team.id, 'retired', 'zero active assignments; closed ' + closed.target.panes.length +
        ' pane(s) and ' + closed.target.tabs.length + ' tab(s); coordinator ended ' + closed.coordinatorEnded +
        ' member attempt(s); ' + closed.alreadyEnded + ' already ended during retirement' + gap,
        actor, request)
      return {
        accepted: true, op: 'team.retire', id: current.team.id, team: host.team(current.team.id)}}) as AnyTeam
}

// Archive a retired team: it keeps its history but stops holding its name. Terminal state.
export function archiveTeam(host: OrgCore, actor: string, request: Extract<Request, { op: 'team.archive' }>) {
  return host.mutate(actor, request, () => host.requireRetire(actor, host.team(request.team)), () => {
      const team = host.team(request.team)
      // Idempotent: an already-archived team is returned without a second history row.
      if (team.state === 'archived')
        return { accepted: true, op: 'team.archive', id: team.id, team }
      requireThat(team.state === 'retired', 'CONFLICT', 'Only a retired team can be archived.')
      host.database.run('UPDATE teams SET state=?,archived_at=? WHERE id=?', 'archived', Date.now(), team.id)
      closeTeamRoom(host.database, team.id)
      host.history(team.id, 'archived', 'explicit archive; name released', actor, request)
      return { accepted: true, op: 'team.archive', id: team.id, team: host.team(team.id)}}) as AnyTeam
}

/** Principal/owner enables or closes an optional team room; required/forbidden are owner-bound. */
export function setTeamRoom(host: OrgCore, actor: string, request: Extract<Request, { op: 'team.room' }>) {
  return host.mutate(actor, request, () => {
      const team = host.team(request.team)
      requireThat(host.isOwner(actor) || team.createdBy === actor, 'DENIED',
        'Room changes require the team principal or owner.')
    }, () => {
      const team = host.team(request.team)
      const template = resolveTemplate(host.teamsBlueprint!, team.template)
      requireThat(!(template.room === 'forbidden' && request.enabled), 'INVALID_REQUEST',
        'Template ' + team.template + ' forbids team rooms.')
      requireThat(!(template.room === 'required' && !request.enabled), 'CONFLICT',
        'Template ' + team.template + ' requires a team room.')
      const room = request.enabled ? openTeamRoom(host.database, team.id) : closeTeamRoom(host.database, team.id)
      host.history(team.id, request.enabled ? 'room_open' : 'room_close', request.reason, actor, request)
      return { accepted: true, op: 'team.room' as const, id: team.id, team: host.team(team.id), room }
    }) as AnyTeam
}
