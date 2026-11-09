import { posix } from 'node:path'
import type { SQLInputValue } from 'node:sqlite'
import type { ZodType } from 'zod'
import { Database } from '../database.ts'
import { digest, findAgent, PRIMARY_ROOT_NAME, resolveWorkspaceRoots, safeWorkspacePath } from '../../policy.ts'
import type { WorkspaceRoots } from '../../policy.ts'
import { loadActiveConfiguration } from '../../loader/index.ts'
import { ManifoldError, requireThat } from '../../errors.ts'
import type { Manifest } from '../../types/policy.ts'
import type { Limits } from '../../types/limits.ts'
import type {
  Assignment, BlockedDependency, TeamsBlueprint, ClaimInput, CoordinationSignal, Expectation, Launcher, PaneProvider,
  Permission, SessionTerminator, Task, TaskState, Team, TeamMember} from '../../types/org.ts'
import { TaskSchema, TeamSchema } from '../../types/org.ts'
import { activeMembers } from '../../teams.ts'
import { activeGrants, effectivePermission } from './grants.ts'
import type { GrantScope } from '../../types/org.ts'
import { coordinationSignal, dependenciesDone, resolveDeadlines } from '../../coordination.ts'
import type { OrgMutationResult, Request } from '../../types/protocol.ts'
import { OrgMutationResultSchema } from '../../types/protocol.ts'
import { AUTHORITY_OPS, GateRunner, applyExternal, gateTransaction } from '../gate.ts'
import { GATE_DECISION_INSERT } from '../schema.ts'
import type { AuthorityView, GateRecord, GateStage, GateVerdict } from '../../types/gate.ts'
import { LaunchService, NO_LAUNCHER, NO_PANE_PROVIDER, readWorkspaceBlock } from '../launch.ts'
import { reachable } from '../seats.ts'
import { ExpectationStore } from '../expectations.ts'
import { readAssignment } from './assignment-reads.ts'
import { NO_TERMINATOR, TerminationService } from '../terminate.ts'

export const ACTIVE = "('assigned','reported','finalized','completion_sent')"
const SHARED_RESOURCES = ['db-schema', 'generated-output', 'api-surface']
export type StoredJson = Record<string, unknown> | unknown[]
export type NotifyAssignment = (actor: string, assignee: string, assignment: string, now: number, rationale?: string) => void
/** Wake one agent with a control notice through the caller's bounded control budget. */
export type NotifyControl = (actor: string, recipient: string, subject: string, body: string) => void
/**
 * The durable fence predicate (§2.2/§2.3): a session's `attempts.policy_generation` is the
 * configuration *basis* its memory was loaded from, and it is authoritative unless a later
 * transition named it. Both fences — the authority guard and this core's assertCurrent — read
 * this one fact, so they can never disagree.
 */
export function fenceMessage(view: AuthorityView): string {
  const named = view.fenced.map(fence => 'generation ' + fence.generation +
    (fence.scope ? ' (' + fence.scope + ')' : '') + ': ' + fence.reason).join('; ')
  return 'This session was loaded from configuration generation ' + view.basisGeneration +
    ' and ' + (view.fenced.length === 1 ? 'a later change fences it' : view.fenced.length +
      ' later changes fence it') + ' [' + named + ']. Restart the session to receive current authority.'
}
export function fenceVerdict(op: string, view: AuthorityView): GateVerdict {
  if (!AUTHORITY_OPS.has(op)) return { kind: 'allow' }
  return view.fenced.length === 0
    ? { kind: 'allow' }
    : { kind: 'deny', code: 'STALE_POLICY', reason: fenceMessage(view) }}
export function requireUnfenced(view: AuthorityView): void {
  requireThat(view.fenced.length === 0, 'STALE_POLICY', fenceMessage(view))}
export function parseStoredJson(text: string): StoredJson {
  try { return JSON.parse(text) as StoredJson } catch {
    throw new ManifoldError('STORAGE_UNAVAILABLE', 'Corrupt organization record; preserve history.') }}

export class OrgCore {
  readonly database: Database
  readonly root: string
  readonly policy: Manifest
  /** Declared workspace roots, resolved once from the active config (primary included). */
  readonly workspaceRoots: WorkspaceRoots
  readonly teamsBlueprint: TeamsBlueprint | undefined
  readonly hash: string
  readonly limits: Limits
  readonly launchService: LaunchService
  readonly expectations: ExpectationStore
  readonly terminations: TerminationService
  readonly notifyAssignment: NotifyAssignment
  readonly notifyControl: NotifyControl
  /** The one runner; org mutations reach it through `mutate`. */
  readonly gate = new GateRunner()
  /**
   * Band A facts carried from the front door. Identity (`identity.binding`) ran OUTSIDE the
   * mutation transaction, at today's placement; `mutate` only re-reads this view.
   */
  private carried: AuthorityView | undefined
  constructor(database: Database, root: string, policy: Manifest,
    teamsBlueprint: TeamsBlueprint | undefined, hash: string, limits: Limits, launcher: Launcher = NO_LAUNCHER,
    paneProvider: PaneProvider = NO_PANE_PROVIDER, terminator: SessionTerminator = NO_TERMINATOR, launchEnv?: Readonly<Record<string, string>>,
    notifyAssignment: NotifyAssignment = () => {}, notifyControl: NotifyControl = () => {}) {
    this.database = database
    this.root = root
    // Resolve the declared roots once: absent workspace => the primary root alone.
    this.workspaceRoots = resolveWorkspaceRoots({ root, workspace: readWorkspaceBlock(root) })
    this.policy = policy
    this.teamsBlueprint = teamsBlueprint
    this.hash = hash
    this.limits = limits
    this.launchService = new LaunchService({
      database, root, humanFacingRole: policy.humanFacingRole, teamsBlueprint, launcher, paneProvider, launchEnv,
      workspaceRoots: this.workspaceRoots,
      parse: (schema, value) => this.parse(schema, value),
      team: (id) => this.team(id), requireCompose: (actor, template) => this.requireCompose(actor, template),
      requireScale: (actor, team) => this.requireScale(actor, team), isOwner: (actor) => this.isOwner(actor),
      limits: { maxActiveAttempts: limits.maxActiveAttempts, reservedAttempts: limits.reservedAttempts },
      history: (team, event, detail, actor, request) => this.history(team, event, detail, actor, request),
      liveAttempt: (agent) => this.liveAttempt(agent),
      mutate: (actor, request, guard, work) => this.mutate(actor, request, guard, work)})
    this.terminations = new TerminationService({ database, terminator,
      liveAttempt: (agent) => this.liveAttempt(agent)})
    this.expectations = new ExpectationStore({ database, deadlines: () => resolveDeadlines(teamsBlueprint),
      parse: (schema, value) => this.parse(schema, value)})
    this.notifyAssignment = notifyAssignment
    this.notifyControl = notifyControl}
  watchdog(owner: string, now: number): Expectation[] { return this.expectations.watchdog(owner, now) }
  liveAttempt(agent: string): boolean {
    return Boolean(this.database.get('SELECT id FROM attempts WHERE agent=? AND ended_at IS NULL', agent))}
  finishLaunches<T extends { ok: true; result?: OrgMutationResult }>(envelope: T): T {
    return this.launchService.finish(envelope)}
  observeLaunches(now: number): number { return this.launchService.observeLaunches(now) }
  /** Hand the front door's band A facts down; `undefined` clears them after the call. */
  setAuthority(view: AuthorityView | undefined): void { this.carried = view }
  // §2.3: the digest equality that used to be this fence is replaced by consultation of the
  // carried band-A view, so an unfenced session keeps authority even though its in-memory
  // configuration is one generation old. A direct call (no carried view — the profile guard's
  // "edited config.json with no rebind" case) keeps the digest comparison unchanged.
  assertCurrent(): void {
    if (this.carried) { requireUnfenced(this.carried); return }
    const current = loadActiveConfiguration(this.root)
    requireThat(current.policyDigest === digest(this.policy) && current.blueprintDigest === this.hash
      && current.limitsDigest === digest(this.limits),
      'STALE_POLICY', 'Configuration changed; stop and reconcile before organization work.')}
  // §2.5: the guards read the EFFECTIVE permission — the blueprint union the member's active
  // grants. With no grants this is byte-identical to the blueprint permission it replaces.
  private permissionOf(actor: string): Permission | undefined {
    requireThat(this.teamsBlueprint, 'DENIED', 'No owner blueprint is active for organization operations.')
    return this.effectivePermissionOf(actor)}
  /** blueprintPermission(role) ∪ activeGrants(agent); monotonic, so it can only add. */
  effectivePermissionOf(actor: string): Permission {
    return effectivePermission(this.blueprintPermissionOf(actor), activeGrants(this.database, actor))}
  /** The blueprint's own permission for the actor's role, before any grant. */
  blueprintPermissionOf(actor: string): Permission | undefined {
    return this.teamsBlueprint?.permissions[findAgent(this.policy, actor).role]}
  /** One durable control notice so a grantee wakes instead of polling (the room-grant pattern). */
  notifyGrant(actor: string, agent: string, capability: string, scope: GrantScope | null, action: 'grant' | 'revoke'): void {
    const detail = scope === null ? capability : capability + ' ' + JSON.stringify(scope)
    this.notifyControl(actor, agent, 'member-' + action, action === 'grant'
      ? 'Permission ' + detail + ' was granted by ' + actor + '; it applies on your next operation, with no restart.'
      : 'Permission ' + detail + ' was revoked by ' + actor + '; operations that needed it are refused from now on.')}
  requireCompose(actor: string, template: string): void {
    const role = this.agentRole(actor)
    const permission = this.permissionOf(actor)
    requireThat(permission?.compose?.templates.includes(template), 'DENIED',
      "role '" + role + "' may not compose template '" + template + "'; teams.permissions." + role +
      '.compose.templates = ' + JSON.stringify(permission?.compose?.templates ?? []) + ' in the active teams blueprint.')}
  requireAssign(actor: string): void {
    const role = this.agentRole(actor)
    requireThat(this.permissionOf(actor)?.mayAssign, 'DENIED',
      "role '" + role + "' may not assign work; teams.permissions." + role + '.mayAssign is false.')}
  requireDispatch(actor: string): void {
    const role = this.agentRole(actor)
    requireThat(this.permissionOf(actor)?.mayDispatch, 'DENIED',
      "role '" + role + "' may not dispatch tasks; teams.permissions." + role + '.mayDispatch is false.')}
  requireScale(actor: string, team: Team): void {
    const role = this.agentRole(actor)
    const permission = this.permissionOf(actor)
    const scale = permission?.scale
    requireThat(scale && scale.templates.includes(team.template), 'DENIED',
      "role '" + role + "' may not scale template '" + team.template + "'; teams.permissions." + role +
      '.scale.templates = ' + JSON.stringify(scale?.templates ?? []) + '.')
    requireThat(scale!.scope === 'all' || team.createdBy === actor, 'DENIED',
      "role '" + role + "' may only scale its own teams (teams.permissions." + role + ".scale.scope = '" +
      scale!.scope + "'); team " + team.id + ' was created by ' + team.createdBy + '.')}
  requireRetire(actor: string, team: Team): void {
    const role = this.agentRole(actor)
    const scope = this.permissionOf(actor)?.retireOwn ?? 'none'
    requireThat(scope !== 'none', 'DENIED',
      "role '" + role + "' may not drain or retire teams; teams.permissions." + role + ".retireOwn = '" + scope + "'.'")
    requireThat(scope === 'all' || team.createdBy === actor, 'DENIED',
      "role '" + role + "' may only retire its own teams (teams.permissions." + role + ".retireOwn = '" + scope +
      "'); team " + team.id + ' was created by ' + team.createdBy + '.')}
  agentRole(actor: string): string { return findAgent(this.policy, actor).role }
  retireScope(actor: string): 'none' | 'own' | 'all' {
    return this.permissionOf(actor)?.retireOwn ?? 'none' }
  isOwner(actor: string): boolean {
    return findAgent(this.policy, actor).role === this.policy.humanFacingRole}
  canReadProjectAssignments(actor: string): boolean {
    return this.teamsBlueprint ? this.effectivePermissionOf(actor).readProjectAssignments : false}
  parse<T>(schema: ZodType<T>, value: unknown): T {
    const parsed = schema.safeParse(value)
    requireThat(parsed.success, 'STORAGE_UNAVAILABLE', 'Corrupt organization record; preserve history.')
    return parsed.data}
  team(id: string): Team {
    const row = this.database.get('SELECT * FROM teams WHERE id=?', id) as | Record<string, SQLInputValue> | undefined
    requireThat(row, 'INVALID_REQUEST', 'Unknown team.')
    const members = this.database.all('SELECT * FROM team_members WHERE team=? ORDER BY rowid', id).map((m) => this.member(m))
    return this.parse(TeamSchema, {
      id: row.id, template: row.template, name: row.name, topology: parseStoredJson(String(row.topology_json)),
      state: row.state, blueprintDigest: row.blueprint_digest, createdBy: row.created_by, createdAt: row.created_at, drainedAt: row.drained_at,
      retiredAt: row.retired_at, archivedAt: row.archived_at, members, memberCount: activeMembers(members).length})}
  private member(row: Record<string, SQLInputValue>): TeamMember {
    return this.parse(TeamSchema.shape.members.element, {
      team: row.team, agent: row.agent, role: row.role, profile: row.profile, joinedAt: row.joined_at, leftAt: row.left_at})}
  task(id: string): Task {
    const row = this.database.get('SELECT * FROM tasks WHERE id=?', id) as | Record<string, SQLInputValue> | undefined
    requireThat(row, 'INVALID_REQUEST', 'Unknown task.')
    const deps = parseStoredJson(String(row.deps_json))
    const owner = this.database.get('SELECT assignee FROM assignments WHERE task=? AND state IN ' + ACTIVE +
      ' ORDER BY rowid DESC LIMIT 1', id) as { assignee?: string } | undefined
    const waitingOn = Array.isArray(deps) ? deps.filter((dep): dep is string => typeof dep === 'string' &&
      (this.database.get('SELECT state FROM tasks WHERE id=?', dep) as { state?: TaskState } | undefined)?.state !== 'done')
      .sort() : []
    return this.parse(TaskSchema, {
      id: row.id, feature: row.feature, kind: row.kind, deps,
      body: row.body, state: row.state, assignee: owner?.assignee ?? null, waitingOn, createdAt: row.created_at,
      blockedBy: Array.isArray(deps) ? this.blockedDependencies(deps.filter((dep): dep is string => typeof dep === 'string')) : []})}
  // A pending task is visibly blocked only by a DIRECT dependency that is already
  // terminal-failed or cancelled. Unfinished dependencies are not blocking evidence.
  private blockedDependencies(deps: string[]): BlockedDependency[] {
    return deps.flatMap((dep) => {
        const row = this.database.get('SELECT state FROM tasks WHERE id=?', dep) as
          | { state?: TaskState } | undefined
        return row?.state === 'failed' || row?.state === 'cancelled' ? [{ task: dep, state: row.state }] : []
      }).sort((a, b) => a.task < b.task ? -1 : a.task > b.task ? 1 : 0)}
  allTeams(): Team[] {
    return this.database.all('SELECT id FROM teams ORDER BY id').map((row) => this.team(String(row.id)))}
  depsDone(task: Task): boolean {
    return dependenciesDone(task.deps, (dep) => (
          this.database.get('SELECT state FROM tasks WHERE id=?', dep) as | { state?: TaskState } | undefined)?.state)}
  signal(team?: Team): CoordinationSignal {
    const count = (sql: string) => Number((this.database.get(sql) as { n: number }).n)
    return coordinationSignal(count("SELECT COUNT(*) AS n FROM tasks WHERE state='ready'"),
      count('SELECT COUNT(*) AS n FROM assignments WHERE state IN ' + ACTIVE), team
        ? count('SELECT COUNT(*) AS n FROM assignments WHERE team=? AND state IN ' + ACTIVE)
        : 0, team ? activeMembers(team.members).length : 0)}
  freeAssignee(team: Team, requested?: string): string | undefined {
    const busy = (agent: string) => Boolean(this.database.get('SELECT id FROM assignments WHERE assignee=? AND state IN ' + ACTIVE, agent))
    const members = activeMembers(team.members)
    // No dead fallback: a caller that gets undefined moves on to the next candidate team.
    const reachableMember = (agent: string) => reachable(this.database, agent)
    if (requested)
      return members.some((member) => member.agent === requested) && !busy(requested) && reachableMember(requested)
        ? requested : undefined
    return members.find((member) => !busy(member.agent) && reachableMember(member.agent))?.agent}
  promoteReadyTasks(): void {
    for (const row of this.database.all("SELECT id FROM tasks WHERE state='pending'")) {
      const task = this.task(String(row.id))
      if (this.depsDone(task))
        this.database.run("UPDATE tasks SET state='ready' WHERE id=?", task.id)}
    // A pre-assigned task is already assigned (dependencies frozen) but its assignee
    // must wait. Wake it once when the dependencies complete; the phase transition is
    // the idempotence marker, so a repeated promotion cannot duplicate the notice.
    for (const row of this.database.all("SELECT id FROM assignments WHERE state='assigned'")) {
      const assignment = this.assignment(String(row.id))
      if (assignment.waiting) continue
      const latest = this.database.get("SELECT phase FROM assignment_phases WHERE assignment=? ORDER BY rowid DESC LIMIT 1", assignment.id) as { phase?: string } | undefined
      if (latest?.phase !== 'waiting') continue
      this.phase(assignment.id, 'assigned', 'Task dependencies are done; work may start.', assignment.assigner,
        { requestId: 'deps-ready-' + assignment.id })
      this.notifyAssignment(assignment.assigner, assignment.assignee, assignment.id, Date.now())}}
  assignment(id: string): Assignment { return readAssignment(this.database, id) }
  private replay(actor: string, request: { requestId: string }): OrgMutationResult | undefined {
    const row = this.database.get('SELECT digest,result FROM org_operations WHERE actor=? AND request_id=?', actor, request.requestId
    ) as { digest?: string; result?: string } | undefined
    if (!row) return undefined
    requireThat(typeof row.digest === 'string' && typeof row.result === 'string',
      'STORAGE_UNAVAILABLE', 'Invalid organization receipt; preserve history.')
    requireThat(row.digest === digest(request), 'CONFLICT', 'Request ID already has different canonical input.')
    try {
      return this.parse(OrgMutationResultSchema, JSON.parse(row.result))} catch {
      throw new ManifoldError('STORAGE_UNAVAILABLE', 'Corrupt organization result; preserve history.')}}
  private record(actor: string, request: { requestId: string }, result: unknown): void {
    this.database.run('INSERT INTO org_operations VALUES(?,?,?,?,?)', actor, request.requestId,
      digest(request), JSON.stringify(result), Date.now())}
  // One runner for every front door (§1.4). Identity is NOT re-evaluated here: band A ran
  // outside this transaction and its facts are carried in. The guard closure is the permission
  // stage (it owns requireAssign/Scale/Compose/Retire and assertClaims), the receipt probe is
  // `replay`, capacity is unused, quality is the pass-through 4a slot, then effect and record.
  mutate(actor: string, request: { requestId: string }, guard: () => void, work: () => OrgMutationResult): OrgMutationResult {
    const authority = this.carried ?? this.unboundAuthority(actor)
    // Call sites pass the parsed protocol request; the runner needs its op and request id.
    const gated = request as unknown as Request
    return gateTransaction(this.gate, this.database, {
      stages: this.gateStages(), identity: this.identityStage(), actor, request: gated,
      context: () => ({ actor, op: gated.op, requestId: request.requestId, now: Date.now(), authority }),
      permissionHook: guard,
      replay: () => this.replay(actor, request),
      record: decision => this.recordGate(decision)},
      () => {
        const result = work()
        this.record(actor, request, result)
        return result})}
  // Fail closed when a mutation somehow arrives without the front-door binding: no carried
  // authority means no proven basis, so an authority move is refused rather than inherited.
  private unboundAuthority(actor: string): AuthorityView {
    const row = this.database.get('SELECT policy_generation AS generation, policy, blueprint, limits' +
      ' FROM metadata WHERE singleton=1') as
      | { generation?: number; policy?: string; blueprint?: string; limits?: string } | undefined
    return {
      attempt: 'unbound', agent: actor, basisGeneration: 0, activeGeneration: Number(row?.generation ?? 0),
      fenced: [],
      configDigests: { policy: String(row?.policy ?? ''), blueprint: String(row?.blueprint ?? ''),
        limits: String(row?.limits ?? '')}}}
  private identityStage(): GateStage {
    return { id: 'identity.binding', phase: 10, fail: 'closed',
      check: ({ request, context }) => fenceVerdict(request.op, context.authority)}}
  private gateStages(): readonly GateStage[] {
    return [
      // Phase 30: organization mutations reserve no per-agent capacity today; the stage keeps
      // the single registry complete so a future bound has a declared home.
      { id: 'budget', phase: 30, fail: 'closed' as const, check: () => ({ kind: 'allow' as const }) },
      // Phase 40: the Jev slot. No goal or rubric configured means no verdict supplied.
      { id: 'quality.alignment', phase: 40, fail: 'open-recorded' as const,
        check: ({ request, context }) => applyExternal(context.external?.['quality.alignment'], context,
          { stage: 'quality.alignment', subjectDigest: digest({ op: request.op, actor: context.actor, request }),
            fail: 'open-recorded' })}]}
  private recordGate(decision: GateRecord): void {
    this.database.run(GATE_DECISION_INSERT, decision.actor, decision.stage, decision.verdict, decision.code,
      decision.reason, decision.op, decision.requestId, decision.subjectDigest, decision.at)}
  history(team: string, event: string, detail: string, actor: string, request: { requestId: string }): void {
    const seq = Number((this.database.get('SELECT COALESCE(MAX(seq),0)+1 AS n FROM teams_history WHERE team=?', team) as { n: number }).n)
    this.database.run('INSERT INTO teams_history(team,seq,event,detail,actor,request_id,digest,at) VALUES(?,?,?,?,?,?,?,?)', team, seq,
      event, detail, actor, request.requestId, digest(request), Date.now())}
  phase(assignment: string, phase: string, detail: string, actor: string, request: { requestId: string }): void {
    this.database.run('INSERT INTO assignment_phases(assignment,phase,detail,actor,request_id,digest,at) VALUES(?,?,?,?,?,?,?)',
      assignment, phase, detail, actor, request.requestId, digest(request), Date.now())}
  reportRound(assignment: string): number {
    const boundary = this.database.get("SELECT MAX(rowid) AS row FROM assignment_phases WHERE assignment=? AND phase='rework'", assignment) as { row?: number } | undefined; return Number((this.database.get('SELECT COUNT(*) AS n FROM assignment_phases WHERE assignment=? AND phase=? AND rowid>?',
          assignment, 'reported', Number(boundary?.row ?? 0)) as { n: number }).n)}
  // A claim path is relative to its named workspace root; the primary root is the
  // default and resolves through the same containment check as before.
  private claimRoot(claim: ClaimInput): string {
    const name = claim.root ?? PRIMARY_ROOT_NAME
    requireThat(this.workspaceRoots.roots.has(name), 'INVALID_REQUEST',
      'Claim root is not a declared workspace root: ' + name + '.')
    return name}
  private rootLabel(root: string | undefined): string {
    const name = root ?? PRIMARY_ROOT_NAME
    return name === PRIMARY_ROOT_NAME ? '' : ' root ' + name}
  private scope(kind: 'path' | 'shared-resource', scope: string, rootName: string = PRIMARY_ROOT_NAME): string {
    if (kind === 'shared-resource') {
      requireThat(SHARED_RESOURCES.includes(scope), 'INVALID_REQUEST', 'Unknown shared resource scope.')
      return scope}
    const value = scope.replaceAll('\\', '/')
    requireThat(!value.startsWith('/') && !/^[A-Za-z]:/.test(value), 'INVALID_REQUEST',
      'Claim paths must be project-relative, for example "src/queue.ts" or "repo/src/queue.ts"; absolute paths are not accepted.')
    const normalized = posix.normalize(value).replace(/\/+$/, '')
    requireThat(normalized && normalized !== '.' && normalized !== '..' &&
        !normalized.startsWith('../'), 'INVALID_REQUEST',
      'Claim path is outside the canonical project; use a path relative to the project root, for example "src/queue.ts".')
    safeWorkspacePath(this.workspaceRoots, rootName, normalized)
    return normalized}
  claimScopes(input: ClaimInput[]): ClaimInput[] {
    const scopes = new Map<string, ClaimInput>()
    for (const claim of input) {
      const root = this.claimRoot(claim)
      const normalized = {
        kind: claim.kind, scope: this.scope(claim.kind, claim.scope, root), root}
      const key = normalized.kind + ':' + root + ':' + normalized.scope
      requireThat(!scopes.has(key), 'INVALID_REQUEST', 'Duplicate claim scope.')
      scopes.set(key, normalized)}
    return [...scopes.values()]}
  // Shared resources stay project-global; a path claim only collides inside its own root.
  private conflict(a: { kind: string; scope: string; root?: string },
    b: { kind: string; scope: string; root?: string }): boolean {
    if (a.kind !== b.kind) return false
    if (a.kind === 'shared-resource') return a.scope === b.scope
    if ((a.root ?? PRIMARY_ROOT_NAME) !== (b.root ?? PRIMARY_ROOT_NAME)) return false
    return (a.scope === b.scope || a.scope.startsWith(b.scope + '/') || b.scope.startsWith(a.scope + '/'))}
  assertClaims(claims: ClaimInput[], ignore?: string): void {
    const active = this.database.all(
      'SELECT assignment,kind,scope,root_name FROM claims WHERE released_at IS NULL') as Array<Record<string, SQLInputValue>>
    for (const claim of claims)
      for (const row of active) {
        if (row.assignment === ignore) continue
        const rowRoot = String(row.root_name ?? PRIMARY_ROOT_NAME)
        requireThat(!this.conflict(claim, {
            kind: String(row.kind), scope: String(row.scope), root: rowRoot}), 'CONFLICT',
          'Claim ' + claim.kind + ':' + claim.scope + this.rootLabel(claim.root) +
          ' conflicts with active assignment ' + row.assignment +
          ' (claim ' + row.kind + ':' + row.scope + this.rootLabel(rowRoot) +
          '). Choose a non-overlapping scope.')}}
  release(assignment: string): void {
    this.database.run('UPDATE claims SET released_at=? WHERE assignment=? AND released_at IS NULL', Date.now(), assignment)}
  deps(task: Task, deps: string[]): void {
    requireThat(new Set(deps).size === deps.length, 'INVALID_REQUEST', 'Duplicate task dependency.')
    for (const dep of deps) {
      requireThat(dep !== task.id, 'INVALID_REQUEST', 'A task cannot depend on itself.')
      requireThat(this.database.get('SELECT id FROM tasks WHERE id=?', dep), 'INVALID_REQUEST', 'Unknown task dependency.')}
    const reaches = (from: string, target: string, seen = new Set<string>()): boolean => {
      if (from === target) return true
      if (seen.has(from)) return false
      seen.add(from)
      const row = this.database.get('SELECT deps_json FROM tasks WHERE id=?', from) as { deps_json: string } | undefined
      if (!row) return false
      let stored: string[]
      try {
        stored = JSON.parse(row.deps_json) as string[]} catch {
        throw new ManifoldError('STORAGE_UNAVAILABLE', 'Corrupt task dependency record; preserve history.')}
      return stored.some((next) => reaches(next, target, seen))}
    for (const dep of deps)
      requireThat(!reaches(dep, task.id), 'CONFLICT', 'Task dependency cycle.')}
}