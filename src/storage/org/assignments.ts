import { randomUUID } from 'node:crypto'
import { ManifoldError } from '../../errors.ts'
import { digest, PRIMARY_ROOT_NAME } from '../../policy.ts'
import { requireThat } from '../../errors.ts'
import { effectiveTopology, taskTemplate } from '../../teams-blueprint.ts'
import type { Assignment, Team } from '../../types/org.ts'
import { activeMembers, assertFinalizeAllowed, assertReportAllowed, leadMember } from '../../teams.ts'
import {
  dispatchTemplate, matchTeams, selectDispatchTeam,
  TERMINAL_ASSIGNMENT_STATES } from '../../coordination.ts'
import type { Request } from '../../types/protocol.ts'
import type { OrgCore } from './core.ts'
import { ACTIVE } from './core.ts'
import { assigneeState, reachable } from '../seats.ts'

type Dispatch = Extract<Request, { op: 'dispatch' }>
// Evidence is accepted as text or as the result object; arrays are not evidence.
const evidenceText = (value: string | Record<string, unknown>): string =>
  typeof value === 'string' ? value : JSON.stringify(value)

function createAssignment(host: OrgCore, actor: string, request: Extract<Request, { op: 'assign' }> | Dispatch,
  team: Team, override?: string): Assignment {
  const task = host.task(request.task)
  const closureTopology = effectiveTopology(team.topology, 'finalized', 'reported')
  if (closureTopology.mode === 'hub') {
    requireThat(host.agentRole(actor) === closureTopology.convergerRole, 'DENIED',
      'Hub team ' + team.name + ' can only be assigned by its converger role ' +
      String(closureTopology.convergerRole) + '; another assigner could never finalize this work.')
  }
  const pending = task.state === 'pending'
  requireThat(task.state === 'ready' || pending, 'CONFLICT',
    'Only a ready task or a dependency-waiting task can be assigned.')
  requireThat(!pending || task.blockedBy.length === 0, 'CONFLICT',
    'Task is blocked by a failed or cancelled dependency; resolve it before assigning.')
  const waiting = pending && !host.depsDone(task)
  const template = dispatchTemplate(host.teamsBlueprint!, team, task.kind)
  const claims = host.claimScopes(request.claims)
  requireThat(claims.length <= host.teamsBlueprint!.caps.maxClaimsPerAssignment, 'LIMIT', 'Claim limit exceeded.')
  const active = Number((host.database.get('SELECT COUNT(*) AS n FROM assignments WHERE state IN ' + ACTIVE) as { n: number }).n)
  if (active >= host.teamsBlueprint!.caps.maxActiveAssignments)
    throw new ManifoldError('LIMIT', 'Active assignment cap reached (' + active + '/' +
      host.teamsBlueprint!.caps.maxActiveAssignments + '). Wait for an assignment to finish; no new assignment was written.')
  const members = activeMembers(team.members)
  // Default to a reachable member; the explicit gate below explains when none exists.
  const fallback = members.find((member) => reachable(host.database, member.agent))?.agent ??
    leadMember(team.members).agent
  const assignee = override ?? request.assignee ?? fallback
  requireThat(members.some((member) => member.agent === assignee), 'DENIED', 'Assignee is not an active team member.')
  const existing = host.database.get('SELECT id,state,team FROM assignments WHERE assignee=? AND state IN ' +
    ACTIVE + ' ORDER BY rowid DESC LIMIT 1', assignee) as
    { id?: string; state?: string; team?: string } | undefined
  if (existing) throw new ManifoldError('CONFLICT', 'Worker ' + assignee + ' already has unfinished assignment ' +
    String(existing.id) + ' in state ' + String(existing.state) + ' (team ' + String(existing.team) +
    '). Finalize/complete or close it before assigning another.')
  const teamActive = Number((host.database.get(
    'SELECT COUNT(*) AS n FROM assignments WHERE team=? AND state IN ' + ACTIVE, team.id) as { n: number }).n)
  const teamLimit = template.bounds.maxConcurrentAssignments
  if (teamActive >= teamLimit) {
    const blockers = host.database.all('SELECT id,assignee,state FROM assignments WHERE team=? AND state IN ' +
      ACTIVE + ' ORDER BY rowid', team.id) as Array<{ id?: string; assignee?: string; state?: string }>
    throw new ManifoldError('LIMIT', 'Team ' + team.name + ' (' + team.id + ') has ' + teamActive + '/' + teamLimit +
      ' active assignments; wait for one to finish before assigning. Blocking: ' +
      (blockers.map(row => String(row.id) + '→' + String(row.assignee) + '(' + String(row.state) + ')').join(', ') || 'none'))
  }
  if (request.parent)
    requireThat(host.database.get('SELECT id FROM assignments WHERE id=?', request.parent),
      'INVALID_REQUEST', 'Unknown parent assignment.')
  // Liveness: work must not be parked on a session that cannot process it. This is an
  // assignment-time check, not a lease; a worker that dies later still stalls.
  const liveness = assigneeState(host.database, assignee)
  requireThat(liveness === 'live' || liveness === 'pending', 'CONFLICT',
    liveness === 'unreconciled'
      ? assignee + ' has an unreconciled launch; reconcile or relaunch it before assigning.'
      : assignee + ' has no live or pending session; relaunch it or assign a running agent.')
  host.assertClaims(claims)
  const id = randomUUID(), now = Date.now()
  const deadlineMs = 'deadlineMs' in request ? request.deadlineMs : undefined
  const revision = digest({
    task: task.id, feature: task.feature, kind: task.kind, body: task.body, deps: task.deps})
  host.database.run(
    `INSERT INTO assignments(id,parent,task,feature_revision,assigner,assignee,team,goal,exclusions,acceptance,state,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, request.parent ?? null, task.id, revision, actor, assignee, team.id,
    request.goal, JSON.stringify(request.exclusions), request.acceptance, 'assigned', now, now)
  for (const claim of claims)
    host.database.run('INSERT INTO claims(id,assignment,kind,scope,root_name,acquired_at) VALUES(?,?,?,?,?,?)',
      randomUUID(), id, claim.kind, claim.scope, claim.root ?? PRIMARY_ROOT_NAME, now)
  host.database.run("UPDATE tasks SET state='assigned' WHERE id=?", task.id)
  host.phase(id, waiting ? 'waiting' : 'assigned', waiting ? 'Waiting for task dependencies.' : request.goal, actor, request)
  host.expectations.onAssign(actor, id, now, deadlineMs)
  host.notifyAssignment(actor, assignee, id, now)
  return host.assignment(id)}

export function assign(host: OrgCore, actor: string, request: Extract<Request, { op: 'assign' }>) {
  return host.mutate(actor, request, () => host.requireAssign(actor), () => {
      const assignment = createAssignment(host, actor, request, host.team(request.team))
      return { accepted: true, op: 'assign', id: assignment.id, assignment }}
  ) as { accepted: true; op: 'assign'; id: string; assignment: Assignment }}

export function dispatch(host: OrgCore, actor: string, request: Dispatch) {
  return host.mutate(actor, request, () => {
      host.requireDispatch(actor)
      host.requireAssign(actor)}, () => {
      const task = host.task(request.task)
      requireThat(task.state === 'ready', 'CONFLICT', 'Only a ready task can be dispatched.')
      requireThat(host.depsDone(task), 'CONFLICT', 'Task dependencies are not all done.')
      taskTemplate(host.teamsBlueprint!, task.kind)
      const counts = new Map<string, number>()
      for (const row of host.database.all('SELECT team, COUNT(*) AS n FROM assignments WHERE state IN ' + ACTIVE + ' GROUP BY team'))
        counts.set(String(row.team), Number(row.n))
      const selection = selectDispatchTeam(matchTeams(host.teamsBlueprint!, task, host.allTeams(), counts))
      for (const candidate of selection.reusable) {
        const assignee = host.freeAssignee(candidate.team, request.assignee)
        if (!assignee) continue
        const assignment = createAssignment(host, actor, request, candidate.team, assignee)
        return { accepted: true, op: 'dispatch', id: assignment.id, assignment }}
      requireThat(!request.assignee, 'DENIED', 'Assignee is not free on an active matching team.')
      throw new ManifoldError('CONFLICT',
        'No active matching team has capacity; compose a team and assign the task directly.')}) as {
    accepted: true
    op: 'dispatch'
    id: string
    assignment?: Assignment}}

/** One terminal verb: completed maps to complete, failed maps to fail. */
export function close(host: OrgCore, actor: string, request: Extract<Request, { op: 'assignment.close' }>) {
  if (request.outcome === 'completed') {
    requireThat(request.evidence !== undefined, 'INVALID_REQUEST', 'assignment.close outcome completed requires evidence.')
    return complete(host, actor, { op: 'complete', requestId: request.requestId,
      assignment: request.assignment, evidence: request.evidence })
  }
  requireThat(request.reason !== undefined, 'INVALID_REQUEST', 'assignment.close outcome failed requires reason.')
  return fail(host, actor, { op: 'fail', requestId: request.requestId,
    assignment: request.assignment, reason: request.reason, outcome: 'failed' })
}

export function report(host: OrgCore, actor: string, request: Extract<Request, { op: 'report' }>) {
  const initial = host.assignment(request.assignment)
  requireThat(actor === initial.assignee, 'DENIED', 'Only the assignee may report this assignment.')
  return host.mutate(actor, request, () => {}, () => {
      const assignment = host.assignment(request.assignment)
      requireThat(!assignment.waiting, 'CONFLICT',
        'Task dependencies are not all done; wait for the dependency-ready notice and nextAction=report.')
      requireThat(assignment.state === 'assigned', 'CONFLICT', 'Assignment is not awaiting a report.')
      const team = host.team(assignment.team)
      // The team's stored topology governs; the template only supplied the default.
      const topology = effectiveTopology(team.topology, 'reported', 'assigned')
      const latest = host.database.get("SELECT phase FROM assignment_phases WHERE assignment=? ORDER BY rowid DESC LIMIT 1", assignment.id) as { phase?: string } | undefined
      const reportCount = latest?.phase === 'rework' && (topology.mode === 'sequential' || topology.mode === 'relay')
        ? Math.max(0, activeMembers(team.members).findIndex(member => member.agent === assignment.assignee))
        : host.reportRound(assignment.id)
      assertReportAllowed({
        topology, members: team.members, actor, reportCount,
        capRounds: host.teamsBlueprint!.caps.meshMaxRounds})
      host.database.run("UPDATE assignments SET state='reported',updated_at=? WHERE id=?", Date.now(), assignment.id)
      host.phase(assignment.id, 'reported', evidenceText(request.evidence), actor, request)
      host.expectations.onReport(assignment.id, assignment.assignee, Date.now())
      return {
        accepted: true, op: 'report', id: assignment.id, assignment: host.assignment(assignment.id)
      }}) as { accepted: true; op: 'report'; id: string; assignment: Assignment }}

export function finalize(host: OrgCore, actor: string, request: Extract<Request, { op: 'finalize' }>) {
  const initial = host.assignment(request.assignment)
  requireThat(actor === initial.assigner, 'DENIED', 'Only the assigner may finalize this assignment.')
  return host.mutate(actor, request, () => {}, () => {
      const assignment = host.assignment(request.assignment)
      requireThat(request.decision === 'rework' || request.rationale === undefined, 'INVALID_REQUEST',
        'Accept does not take a rationale.')
      if (assignment.state === 'completion_sent') {
        requireThat(request.decision === 'accept', 'CONFLICT', 'Completion can only be acknowledged with accept.')
        host.database.run("UPDATE assignments SET state='completed',updated_at=? WHERE id=?", Date.now(), assignment.id)
        host.release(assignment.id)
        host.database.run("UPDATE tasks SET state='done' WHERE id=?", assignment.task)
        host.promoteReadyTasks()
        host.phase(assignment.id, 'completed', 'assigner accepted completion', actor, request)
        host.expectations.onCompleted(assignment.id, Date.now())
        return {
          accepted: true, op: 'finalize', id: assignment.id, assignment: host.assignment(assignment.id)}}
      requireThat(assignment.state === 'reported', 'CONFLICT', 'Assignment is not awaiting a decision.')
      const team = host.team(assignment.team)
      assertFinalizeAllowed({
        topology: team.topology, members: team.members, actor, reportCount: host.reportRound(assignment.id),
        capRounds: host.teamsBlueprint!.caps.meshMaxRounds})
      const now = Date.now(); if (request.decision === 'rework') {
        requireThat(request.rationale !== undefined, 'INVALID_REQUEST', 'Rework requires an assigner rationale.')
        host.database.run("UPDATE assignments SET state='assigned',updated_at=? WHERE id=?", now, assignment.id)
        host.phase(assignment.id, 'rework', request.rationale, actor, request)
        host.expectations.onRework(assignment.id, assignment.assigner, now)
        host.notifyAssignment(actor, assignment.assignee, assignment.id, now, request.rationale)
        return { accepted: true, op: 'finalize', id: assignment.id, assignment: host.assignment(assignment.id)}}
      host.database.run("UPDATE assignments SET state='finalized',updated_at=? WHERE id=?", now, assignment.id)
      host.phase(assignment.id, 'finalized', request.decision, actor, request)
      host.expectations.onFinalize(assignment.id, assignment.assigner, now)
      return { accepted: true, op: 'finalize', id: assignment.id, assignment: host.assignment(assignment.id)
      }}) as { accepted: true; op: 'finalize'; id: string; assignment: Assignment }}

export function complete(host: OrgCore, actor: string, request: Extract<Request, { op: 'complete' }>) {
  const initial = host.assignment(request.assignment)
  requireThat(actor === initial.assignee, 'DENIED', 'Only the assignee may complete this assignment.')
  return host.mutate(actor, request, () => {}, () => {
      const assignment = host.assignment(request.assignment)
      requireThat(assignment.state === 'finalized', 'CONFLICT', 'Not finalized: read org.assignments and wait for nextAction=complete. Only the assigner may finalize; never finalize as assignee.')
      host.database.run("UPDATE assignments SET state='completion_sent',updated_at=? WHERE id=?", Date.now(), assignment.id)
      host.phase(assignment.id, 'completion_sent', evidenceText(request.evidence), actor, request)
      host.expectations.onComplete(assignment.id, assignment.assignee, Date.now())
      return {
        accepted: true, op: 'complete', id: assignment.id, assignment: host.assignment(assignment.id)
      }}) as { accepted: true; op: 'complete'; id: string; assignment: Assignment }}

export function fail(host: OrgCore, actor: string, request: Extract<Request, { op: 'fail' }>) {
  const initial = host.assignment(request.assignment)
  requireThat(actor === initial.assigner || actor === initial.assignee, 'DENIED', 'Only an accountable actor may fail this assignment.')
  return host.mutate(actor, request, () => {}, () => {
      const assignment = host.assignment(request.assignment)
      requireThat(!TERMINAL_ASSIGNMENT_STATES.includes(assignment.state), 'CONFLICT', 'Assignment is already terminal.')
      host.database.run('UPDATE assignments SET state=?,updated_at=? WHERE id=?', request.outcome, Date.now(), assignment.id)
      host.release(assignment.id)
      host.database.run('UPDATE tasks SET state=? WHERE id=?', request.outcome, assignment.task)
      host.phase(assignment.id, request.outcome, request.reason, actor, request)
      host.expectations.onClose(assignment.id, Date.now())
      return {
        accepted: true, op: 'fail', id: assignment.id, assignment: host.assignment(assignment.id)
      }}) as { accepted: true; op: 'fail'; id: string; assignment: Assignment }}
