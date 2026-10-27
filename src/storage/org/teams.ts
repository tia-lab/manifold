import { resolveTemplate } from '../../teams-blueprint.ts'
import { ManifoldError, requireThat } from '../../errors.ts'
import { digest } from '../../policy.ts'
import type { Launch, Team } from '../../types/org.ts'
import { assertTeamTransition } from '../../teams.ts'
import { validateScale } from '../../coordination.ts'
import type { OrgMutationResult, Request } from '../../types/protocol.ts'
import { OrgMutationResultSchema } from '../../types/protocol.ts'
import type { TerminationPlan } from '../terminate.ts'
import type { OrgCore } from './core.ts'
import { ACTIVE } from './core.ts'

type ScaleTeam = Extract<Request, { op: 'team.scale' }>
type AnyTeam = {
  accepted: true
  op: 'team.drain' | 'team.retire'
  id: string
  team: Team}

export function scaleTeam(host: OrgCore, actor: string, request: ScaleTeam) {
  return host.mutate(actor, request, () => host.requireScale(actor, host.team(request.team)), () => {
      requireThat(Boolean(request.add) !== Boolean(request.remove), 'INVALID_REQUEST', 'team.scale requires exactly one add or remove.')
      const team = host.team(request.team)
      const template = resolveTemplate(host.teamsBlueprint!, team.template)
      const action = request.add ? { kind: 'add' as const, member: request.add } : { kind: 'remove' as const, agent: request.remove! }
      validateScale(team, template, action, host.policy, host.teamsBlueprint!.caps.maxMembersPerTeam)
      const now = Date.now()
      if (request.add) {
        const existing = host.database.get('SELECT role,profile FROM team_members WHERE team=? AND agent=?', team.id, request.add.agent
        ) as { role: string; profile: string | null } | undefined
        if (existing) {
          requireThat(existing.role === request.add.role && existing.profile === (request.add.profile ?? null), 'CONFLICT',
            'A removed member cannot rejoin with a different role or profile.')
          host.database.run('UPDATE team_members SET left_at=NULL WHERE team=? AND agent=?', team.id, request.add.agent)} else
          host.database.run('INSERT INTO team_members(team,agent,role,profile,joined_at) VALUES(?,?,?,?,?)', team.id, request.add.agent,
            request.add.role, request.add.profile ?? null, now)} else {
        const active = host.database.get('SELECT id FROM assignments WHERE assignee=? AND state IN ' + ACTIVE,
          request.remove!) as { id: string } | undefined
        requireThat(!active, 'CONFLICT', 'Cannot remove a member with an active assignment.')
        host.database.run('UPDATE team_members SET left_at=? WHERE team=? AND agent=? AND left_at IS NULL', now, team.id,
          request.remove!)}
      requireThat(!(request.remove && request.launch), 'INVALID_REQUEST', 'team.scale launch applies only to an added member.')
      const updated = host.team(team.id)
      const recorded = request.add && request.launch ? host.launchService.recordScale(actor, updated, team.template, request.add, true
            ) : undefined
      host.history(team.id, request.add ? 'scale_add' : 'scale_remove', request.reason, actor, request)
      return {
        accepted: true, op: 'team.scale', id: team.id, team: updated,
        ...(recorded ? { intent: recorded.intent } : {}),...(recorded?.launches.length ? { launches: recorded.launches } : {})}}) as {
    accepted: true
    op: 'team.scale'
    id: string
    team: Team
    intent?: string
    launches?: Launch[]}}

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
  if (template.retirePolicy.mode === 'owner')
    requireThat(host.isOwner(actor), 'DENIED', 'This template requires the owner path to retire.')
  const termination = host.terminations.plan(team.id)
  requireThat(!termination.attempts.some(entry => entry.agent === actor), 'CONFLICT',
    'Refusing to end the caller\'s own live attempt during retirement; stop this session after handing off.')
  // W15: only provisioned panes are coordinator-terminated. A live member with no
  // open provisioned pane is surfaced in history, never silently ended or refused.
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

// Self-inflicted ends are tolerated; a new or rebound live attempt is not.
const attemptsSubset = (plan: TerminationPlan, current: TerminationPlan) =>
  current.attempts.every(entry => plan.attempts.some(
    planned => planned.agent === entry.agent && planned.attempt === entry.attempt))

export function simpleTeam(host: OrgCore, actor: string, request: Extract<Request, { op: 'team.drain' | 'team.retire' }>) {
  if (request.op === 'team.drain') {
    return host.mutate(actor, request, () => host.requireRetire(actor, host.team(request.team)), () => {
        const team = host.team(request.team)
        assertTeamTransition(team.state, 'draining')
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

