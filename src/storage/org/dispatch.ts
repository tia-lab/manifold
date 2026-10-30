import type { Request } from '../../types/protocol.ts'
import type { AuthorityView } from '../../types/gate.ts'
import { ManifoldError } from '../../errors.ts'
import { OrgCore } from './core.ts'
import { assignmentPage, phasePage } from './assignment-reads.ts'
import * as reads from './reads.ts'
import * as teams from './teams.ts'
import * as tasks from './tasks.ts'
import * as assignments from './assignments.ts'
import * as compose from './compose.ts'
import * as grants from './grants.ts'


export class OrgStorage extends OrgCore {
  execute(actor: string, request: Request, authority?: AuthorityView) {
    // Pillar 5 band A already resolved identity OUTSIDE the mutation transaction; mutate()
    // consumes these facts, and a view from an earlier call is never left behind. It is set
    // before assertCurrent so the carried fence set, not a digest comparison, decides §2.3.
    this.setAuthority(authority)
    this.assertCurrent()
    try { return this.route(actor, request) } finally { this.setAuthority(undefined) }
  }

  private route(actor: string, request: Request) {
    switch (request.op) {
      case 'whoami': return { ok: true, ...reads.whoami(this, actor) }
      case 'org.status': return { ok: true, ...reads.status(this) }
      case 'org.teams.config': return { ok: true, ...reads.blueprintSummary(this) }
      case 'org.teams': return { ok: true, ...reads.teamPage(this, request) }
      case 'org.tasks': return { ok: true, ...reads.taskPage(this, request) }
      case 'org.assignments': return { ok: true, ...assignmentPage(this.database, actor, this.isOwner(actor), request,
        this.canReadProjectAssignments(actor)) }
      case 'org.phases': return { ok: true, ...phasePage(this.database, actor, this.isOwner(actor), request) }
      case 'org.ready': return { ok: true, ...reads.readyTaskPage(this, request) }
      case 'org.launches': return { ok: true, ...this.launchService.page(request) }
      case 'org.list': return this.list(actor, request)
      case 'assignment.close': return { ok: true, result: assignments.close(this, actor, request) }
      case 'team.compose': return { ok: true, result: compose.composeTeam(this, actor, request) }
      case 'team.scale': return { ok: true, result: teams.scaleTeam(this, actor, request) }
      case 'team.drain': case 'team.retire': return { ok: true, result: teams.simpleTeam(this, actor, request) }
      case 'team.archive': return { ok: true, result: teams.archiveTeam(this, actor, request) }
      case 'team.room': return { ok: true, result: teams.setTeamRoom(this, actor, request) }
      case 'team.launch': return { ok: true, result: this.launchService.launch(actor, request) }
      case 'team.reconcile': return { ok: true, result: this.launchService.reconcile(actor, request) }
      case 'task.create': return { ok: true, result: tasks.createTask(this, actor, request) }
      case 'task.deps': return { ok: true, result: tasks.taskDeps(this, actor, request) }
      case 'feature.plan': return { ok: true, result: tasks.featurePlan(this, actor, request) }
      case 'dispatch': return { ok: true, result: assignments.dispatch(this, actor, request) }
      case 'assign': return { ok: true, result: assignments.assign(this, actor, request) }
      case 'report': return { ok: true, result: assignments.report(this, actor, request) }
      case 'finalize': return { ok: true, result: assignments.finalize(this, actor, request) }
      case 'complete': return { ok: true, result: assignments.complete(this, actor, request) }
      case 'fail': return { ok: true, result: assignments.fail(this, actor, request) }
      case 'member.grant': return { ok: true, result: grants.grant(this, actor, request) }
      case 'member.revoke': return { ok: true, result: grants.revoke(this, actor, request) }
      default: throw new ManifoldError('INVALID_REQUEST', 'Not an organization operation.')}
  }

  private list(actor: string, request: Extract<Request, { op: 'org.list' }>) {
    const { after, limit } = request
    switch (request.kind) {
      case 'teams': return { ok: true, kind: request.kind, ...reads.teamPage(this, { op: 'org.teams', after, limit }) }
      case 'tasks': return { ok: true, kind: request.kind, ...reads.taskPage(this, { op: 'org.tasks', after, limit }) }
      case 'assignments': return { ok: true, kind: request.kind,
        ...assignmentPage(this.database, actor, this.isOwner(actor),
          { op: 'org.assignments', after, limit, scope: request.scope }, this.canReadProjectAssignments(actor)) }
      case 'phases': {
        const assignment = request.assignment
        if (!assignment) throw new ManifoldError('INVALID_REQUEST', 'org.list kind "phases" requires assignment.')
        return { ok: true, kind: request.kind,
          ...phasePage(this.database, actor, this.isOwner(actor),
            { op: 'org.phases', assignment, after: 0, limit, contentAfter: 0, chunk: 4096 }) }
      }
      case 'ready': return { ok: true, kind: request.kind, ...reads.readyTaskPage(this, { op: 'org.ready', after, limit }) }
      case 'launches': return { ok: true, kind: request.kind, ...this.launchService.page({ op: 'org.launches', after, limit }) }
    }
  }
}