import { randomUUID } from 'node:crypto'
import { digest } from '../../policy.ts'
import { requireThat } from '../../errors.ts'
import { effectiveTopology, resolveTemplate, taskTemplate } from '../../teams-blueprint.ts'
import type { Assignment, Task, Team, TeamProposal } from '../../types/org.ts'
import { TeamProposalSchema } from '../../types/org.ts'
import { activeMembers, assertFinalizeAllowed, assertReportAllowed, leadMember } from '../../teams.ts'
import {
  dispatchTemplate, matchTeams, selectDispatchTeam, suggestMembers, teamOccupants,
  TERMINAL_ASSIGNMENT_STATES, validateTeamMembers} from '../../coordination.ts'
import type { Request } from '../../types/protocol.ts'
import type { OrgCore } from './core.ts'
import { ACTIVE, parseStoredJson } from './core.ts'

type Dispatch = Extract<Request, { op: 'dispatch' }>

function createAssignment(host: OrgCore, actor: string, request: Extract<Request, { op: 'assign' }> | Dispatch,
  team: Team, override?: string): Assignment {
  const task = host.task(request.task)
  requireThat(task.state === 'ready', 'CONFLICT', 'Only a ready task can be assigned.')
  const template = dispatchTemplate(host.teamsBlueprint!, team, task.kind)
  const claims = host.claimScopes(request.claims)
  requireThat(claims.length <= host.teamsBlueprint!.caps.maxClaimsPerAssignment, 'LIMIT', 'Claim limit exceeded.')
  const active = Number((host.database.get('SELECT COUNT(*) AS n FROM assignments WHERE state IN ' + ACTIVE) as { n: number }).n)
  requireThat(active < host.teamsBlueprint!.caps.maxActiveAssignments, 'LIMIT', 'Active assignment cap reached.')
  const members = activeMembers(team.members)
  const assignee = override ?? request.assignee ?? leadMember(team.members).agent
  requireThat(members.some((member) => member.agent === assignee), 'DENIED', 'Assignee is not an active team member.')
  requireThat(!host.database.get('SELECT id FROM assignments WHERE assignee=? AND state IN ' + ACTIVE, assignee
    ), 'CONFLICT', 'Worker already has an unfinished incoming assignment.')
  requireThat(Number((host.database.get(
          'SELECT COUNT(*) AS n FROM assignments WHERE team=? AND state IN ' + ACTIVE, team.id) as { n: number }
      ).n) < template.bounds.maxConcurrentAssignments, 'LIMIT', 'Team concurrency cap reached.')
  if (request.parent)
    requireThat(host.database.get('SELECT id FROM assignments WHERE id=?', request.parent),
      'INVALID_REQUEST', 'Unknown parent assignment.')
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
    host.database.run('INSERT INTO claims(id,assignment,kind,scope,acquired_at) VALUES(?,?,?,?,?)', randomUUID(), id,
      claim.kind, claim.scope, now)
  host.database.run("UPDATE tasks SET state='assigned' WHERE id=?", task.id)
  host.phase(id, 'assigned', request.goal, actor, request)
  host.expectations.onAssign(actor, id, now, deadlineMs)
  host.notifyAssignment(actor, assignee, id, now)
  return host.assignment(id)}

export function assign(host: OrgCore, actor: string, request: Extract<Request, { op: 'assign' }>) {
  return host.mutate(actor, request, () => host.requireAssign(actor), () => {
      const assignment = createAssignment(host, actor, request, host.team(request.team))
      return { accepted: true, op: 'assign', id: assignment.id, assignment }}
  ) as { accepted: true; op: 'assign'; id: string; assignment: Assignment }}

function proposeCreation(host: OrgCore, actor: string, request: Dispatch, task: Task, selection: ReturnType<typeof selectDispatchTeam>): TeamProposal {
  const template = taskTemplate(host.teamsBlueprint!, task.kind)
  host.requireCompose(actor, template.id)
  const existing = host.database.get(`SELECT t.id,t.template,t.created_at,ci.id AS intent_id,ci.members_json FROM teams t
    JOIN creation_intents ci ON ci.team=t.id WHERE t.state='proposed' AND t.template=? ORDER BY t.created_at,t.id LIMIT 1`, template.id
  ) as | {
        id: string
        template: string
        created_at: number
        intent_id: string
        members_json: string} | undefined
  const signal = host.signal()
  if (existing)
    return {
      kind: 'creation', team: existing.id, template: existing.template, intent: existing.intent_id,
      evidence: 'existing creation intent for template ' + existing.template, signal, createdAt: existing.created_at, members: host.parse(
        TeamProposalSchema.shape.members, parseStoredJson(existing.members_json))}
  const members = suggestMembers(template, host.policy, teamOccupants(host.allTeams()))
  validateTeamMembers(template, members, host.policy, host.teamsBlueprint!.caps.maxMembersPerTeam)
  const count = Number((host.database.get("SELECT COUNT(*) AS n FROM teams WHERE state IN ('proposed','forming','active','draining')") as { n: number }).n)
  requireThat(count < host.teamsBlueprint!.caps.maxTeams, 'LIMIT', 'Team cap reached.')
  const id = randomUUID(), now = Date.now()
  const evidence = 'dispatch task ' + task.id + ' kind ' +
    task.kind + ' matched template ' + template.id + '; no active capacity; draining=' +
    selection.draining.length + '; at-capacity=' + selection.atCapacity.length
  host.database.run('INSERT INTO teams(id,template,name,topology_json,state,blueprint_digest,created_by,created_at) VALUES(?,?,?,?,?,?,?,?)',
    id, template.id, template.id + '-' + id.slice(0, 8), JSON.stringify(template.topology), 'proposed', host.hash, actor, now)
  const intent = randomUUID()
  host.database.run(
    'INSERT INTO creation_intents(id,team,template,members_json,proposed_by,state,reconciled_outcome) VALUES(?,?,?,?,?,?,?)', intent,
    id, template.id, JSON.stringify(members), actor, 'proposed', null)
  host.history(id, 'proposed', evidence, actor, request)
  return {
    kind: 'creation', team: id, template: template.id, intent, evidence, members, signal, createdAt: now}}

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
      const proposal = proposeCreation(host, actor, request, task, selection)
      return {
        accepted: true, op: 'dispatch', id: proposal.team!, proposal, intent: proposal.intent}}) as {
    accepted: true
    op: 'dispatch'
    id: string
    assignment?: Assignment
    proposal?: TeamProposal
    intent?: string}}

export function report(host: OrgCore, actor: string, request: Extract<Request, { op: 'report' }>) {
  const initial = host.assignment(request.assignment)
  requireThat(actor === initial.assignee, 'DENIED', 'Only the assignee may report this assignment.')
  return host.mutate(actor, request, () => {}, () => {
      const assignment = host.assignment(request.assignment)
      requireThat(assignment.state === 'assigned', 'CONFLICT', 'Assignment is not awaiting a report.')
      const team = host.team(assignment.team)
      const template = resolveTemplate(host.teamsBlueprint!, team.template)
      const topology = effectiveTopology(template.topology, 'reported', 'assigned')
      const latest = host.database.get("SELECT phase FROM assignment_phases WHERE assignment=? ORDER BY rowid DESC LIMIT 1", assignment.id) as { phase?: string } | undefined
      const reportCount = latest?.phase === 'rework' && (topology.mode === 'sequential' || topology.mode === 'relay')
        ? Math.max(0, activeMembers(team.members).findIndex(member => member.agent === assignment.assignee))
        : host.reportRound(assignment.id)
      assertReportAllowed({
        topology: template.topology, members: team.members, actor, reportCount,
        capRounds: host.teamsBlueprint!.caps.meshMaxRounds})
      host.database.run("UPDATE assignments SET state='reported',updated_at=? WHERE id=?", Date.now(), assignment.id)
      host.phase(assignment.id, 'reported', request.evidence, actor, request)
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
      const template = resolveTemplate(host.teamsBlueprint!, team.template)
      assertFinalizeAllowed({
        topology: template.topology, members: team.members, actor, reportCount: host.reportRound(assignment.id),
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
      host.phase(assignment.id, 'completion_sent', request.evidence, actor, request)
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
