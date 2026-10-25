import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { posix } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SQLInputValue } from 'node:sqlite'
import type { ZodType } from 'zod'
import { Database } from './database.ts'
import { BLUEPRINT_COLUMN, ORG_SCHEMA, SCHEMA_VERSION } from './schema.ts'
import { digest, findAgent, safePath } from '../policy.ts'
import {
  blueprintDigest, blueprintSummary, loadBlueprint, resolveTemplate, taskTemplate} from '../blueprint.ts'
import { ManifoldError, requireThat, safeError } from '../errors.ts'
import type { Manifest } from '../types/policy.ts'
import type {
  Assignment, Blueprint, Claim, ClaimInput, CoordinationSignal, Expectation, Launch, Launcher, PaneProvider,
  Permission, SessionTerminator, Task, TaskState, Team, TeamMember, TeamProposal} from '../types/org.ts'
import {
  AssignmentSchema, ClaimSchema, TaskSchema, TeamProposalSchema, TeamSchema} from '../types/org.ts'
import {
  activeMembers, assertFinalizeAllowed, assertReportAllowed, assertTeamTransition, leadMember} from '../teams.ts'
import {
  coordinationSignal, dependenciesDone, dispatchTemplate, matchTeams, reconcileBoundary, selectDispatchTeam, suggestMembers, teamOccupants,
  resolveDeadlines, TERMINAL_ASSIGNMENT_STATES, validateScale, validateTeamMembers} from '../coordination.ts'
import type { OrgMutationResult, Request } from '../types/protocol.ts'
import { OrgMutationResultSchema } from '../types/protocol.ts'
import { LaunchService, NO_LAUNCHER, NO_PANE_PROVIDER } from './launch.ts'
import { ExpectationStore } from './expectations.ts'
import { NO_TERMINATOR, TerminationService } from './terminate.ts'

const STATE = '.pi/manifold/state/manifold.sqlite'
const ACTIVE = "('assigned','reported','finalized','completion_sent')"
const SHARED_RESOURCES = ['db-schema', 'generated-output', 'api-surface']
type StoredJson = Record<string, unknown> | unknown[]
const json = (text: string): StoredJson => {
  try { return JSON.parse(text) as StoredJson } catch { throw new ManifoldError('STORAGE_UNAVAILABLE', 'Corrupt organization record; preserve history.') } }
type CreateTeam = Extract<Request, { op: 'team.create' }>
type ScaleTeam = Extract<Request, { op: 'team.scale' }>
type Dispatch = Extract<Request, { op: 'dispatch' }>
type AnyTeam = {
  accepted: true
  op: 'team.drain' | 'team.retire'
  id: string
  team: Team}

function hasBlueprintColumn(database: DatabaseSync | Database): boolean {
  const columns = database instanceof Database
      ? database.all('PRAGMA table_info(metadata)') : database.prepare('PRAGMA table_info(metadata)').all()
  return columns.some((column: { name?: string }) => column.name === 'blueprint')}
function addBlueprintColumn(database: DatabaseSync | Database): void {
  if (hasBlueprintColumn(database)) return
  if (database instanceof Database) database.db.exec(BLUEPRINT_COLUMN)
  else database.exec(BLUEPRINT_COLUMN)}
function prepare(root: string, project: string, policy: string, blueprint: string): void {
  const path = safePath(root, STATE)
  for (const suffix of ['-wal', '-shm']) safePath(root, STATE + suffix)
  if (!existsSync(path)) return
  let database: DatabaseSync | undefined
  try {
    database = new DatabaseSync(path, { timeout: 5000 })
    database.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;')
    const metadata = database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='metadata'").get()
    if (!metadata) return
    const row = database.prepare('SELECT * FROM metadata WHERE singleton=1')
      .get() as | { version?: number; project?: string; root?: string; policy?: string } | undefined
    if (!row || row.version === SCHEMA_VERSION) return
    requireThat(row.version === 1, 'STORAGE_UNAVAILABLE', 'Incompatible database (stored version ' +
        String(row.version) + ' versus running ' + SCHEMA_VERSION + '); do not reset history.')
    requireThat(row.project === project && row.root === root, 'STORAGE_UNAVAILABLE', 'Incompatible database (stored project/root ' +
        String(row.project) + ' ' + String(row.root) + ' versus running ' + project + ' ' + root + '); do not reset history.')
    requireThat(row.policy === policy, 'STALE_POLICY', 'Stored policy differs; reconcile before migration.')
    database.exec('BEGIN IMMEDIATE')
    const live = database.prepare('SELECT COUNT(*) AS n FROM attempts WHERE ended_at IS NULL').get() as { n: number }
    requireThat(Number(live.n) === 0, 'STALE_ATTEMPT', 'Schema v2 upgrade requires zero live attempts.')
    database.exec(ORG_SCHEMA)
    addBlueprintColumn(database)
    database.prepare('UPDATE metadata SET version=?, blueprint=? WHERE singleton=1').run(SCHEMA_VERSION, blueprint)
    database.exec('COMMIT')} catch (error) {
    if (database) {
      try {
        database.exec('ROLLBACK')} catch {
        /* retain original diagnostic */}}
    throw safeError(error)} finally {
    database?.close()}}
export function prepareOrgSchema(root: string, project: string, policy: string, blueprint: string): void {
  prepare(root, project, policy, blueprint)}
export function ensureOrgSchema(database: Database, blueprint: string): void {
  addBlueprintColumn(database)
  database.db.exec(ORG_SCHEMA)
  const row = database.get('SELECT blueprint FROM metadata WHERE singleton=1') as { blueprint?: string } | undefined
  const stored = String(row?.blueprint ?? '')
  if (stored === blueprint) return
  if (stored === '' && blueprint !== '') {
    const boundary = reconcileBoundary(database)
    const assignments = Number((database.get('SELECT COUNT(*) AS n FROM assignments') as { n: number }).n)
    if (boundary.safe && boundary.teams === 0 && assignments === 0) {
      database.run('UPDATE metadata SET blueprint=? WHERE singleton=1', blueprint)
      return}}
  throw new ManifoldError('STALE_POLICY', 'Blueprint differs from the stored digest; reconcile before activation.')}

export class OrgStorage {
  private readonly database: Database
  private readonly root: string
  private readonly policy: Manifest
  private readonly blueprint: Blueprint | undefined
  private readonly hash: string
  private readonly launchService: LaunchService
  private readonly expectations: ExpectationStore
  private readonly terminations: TerminationService
  constructor(database: Database, root: string, policy: Manifest,
    blueprint: Blueprint | undefined, hash: string, launcher: Launcher = NO_LAUNCHER,
    paneProvider: PaneProvider = NO_PANE_PROVIDER, terminator: SessionTerminator = NO_TERMINATOR, launchEnv?: Readonly<Record<string, string>>) {
    this.database = database
    this.root = root
    this.policy = policy
    this.blueprint = blueprint
    this.hash = hash
    this.launchService = new LaunchService({
      database, root, blueprint, launcher, paneProvider, launchEnv, parse: (schema, value) => this.parse(schema, value),
      team: (id) => this.team(id), requireCreate: (actor, template) => this.requireCreate(actor, template),
      requireScale: (actor) => this.requireScale(actor), isOwner: (actor) => this.isOwner(actor),
      history: (team, event, detail, actor, request) => this.history(team, event, detail, actor, request),
      liveAttempt: (agent) => this.liveAttempt(agent),
      mutate: (actor, request, guard, work) => this.mutate(actor, request, guard, work)})
    this.terminations = new TerminationService({ database, terminator,
      liveAttempt: (agent) => this.liveAttempt(agent)})
    this.expectations = new ExpectationStore({ database, deadlines: () => resolveDeadlines(blueprint),
      parse: (schema, value) => this.parse(schema, value)})}
  watchdog(owner: string, now: number): Expectation[] { return this.expectations.watchdog(owner, now) }
  private liveAttempt(agent: string): boolean {
    return Boolean(this.database.get('SELECT id FROM attempts WHERE agent=? AND ended_at IS NULL', agent))}
  finishLaunches<T extends { ok: true; result?: OrgMutationResult }>(envelope: T): T {
    return this.launchService.finish(envelope)}
  assertCurrent(): void {
    requireThat(blueprintDigest(loadBlueprint(this.root)) === this.hash,
      'STALE_POLICY', 'Blueprint changed; stop and reconcile before organization work.')}
  private require(actor: string, check: (permission: Permission) => boolean, message: string): void {
    requireThat(this.blueprint, 'DENIED', 'No owner blueprint is active for organization operations.')
    const permission = this.blueprint.permissions[findAgent(this.policy, actor).role]
    requireThat(permission && check(permission), 'DENIED', message)}
  private requireCreate(actor: string, template: string): void {
    this.require(actor, (permission) => permission.mayCreateTeam.includes(template), 'Role cannot create this template.')}
  private requireAssign(actor: string): void {
    this.require(actor, (p) => p.mayAssign, 'Role cannot assign work.')}
  private requireDispatch(actor: string): void {
    this.require(actor, (p) => p.mayDispatch, 'Role cannot dispatch tasks.')}
  private requireScale(actor: string): void {
    this.require(actor, (p) => p.mayScaleTeam, 'Role cannot scale teams.')}
  private requireRetire(actor: string): void {
    this.require(actor, (p) => p.mayRetireTeam, 'Role cannot drain or retire teams.')}
  private isOwner(actor: string): boolean {
    return findAgent(this.policy, actor).role === this.policy.humanFacingRole}
  private parse<T>(schema: ZodType<T>, value: unknown): T {
    const parsed = schema.safeParse(value)
    requireThat(parsed.success, 'STORAGE_UNAVAILABLE', 'Corrupt organization record; preserve history.')
    return parsed.data}
  private team(id: string): Team {
    const row = this.database.get('SELECT * FROM teams WHERE id=?', id) as | Record<string, SQLInputValue> | undefined
    requireThat(row, 'INVALID_REQUEST', 'Unknown team.')
    const members = this.database.all('SELECT * FROM team_members WHERE team=? ORDER BY rowid', id).map((m) => this.member(m))
    return this.parse(TeamSchema, {
      id: row.id, template: row.template, name: row.name, topology: json(String(row.topology_json)),
      state: row.state, blueprintDigest: row.blueprint_digest, createdAt: row.created_at, drainedAt: row.drained_at,
      retiredAt: row.retired_at, archivedAt: row.archived_at, members, memberCount: activeMembers(members).length})}
  private member(row: Record<string, SQLInputValue>): TeamMember {
    return this.parse(TeamSchema.shape.members.element, {
      team: row.team, agent: row.agent, role: row.role, profile: row.profile, joinedAt: row.joined_at, leftAt: row.left_at})}
  private task(id: string): Task {
    const row = this.database.get('SELECT * FROM tasks WHERE id=?', id) as | Record<string, SQLInputValue> | undefined
    requireThat(row, 'INVALID_REQUEST', 'Unknown task.')
    return this.parse(TaskSchema, {
      id: row.id, feature: row.feature, kind: row.kind, deps: json(String(row.deps_json)),
      body: row.body, state: row.state, createdAt: row.created_at})}
  private allTeams(): Team[] {
    return this.database.all('SELECT id FROM teams ORDER BY id').map((row) => this.team(String(row.id)))}
  private depsDone(task: Task): boolean {
    return dependenciesDone(task.deps, (dep) => (
          this.database.get('SELECT state FROM tasks WHERE id=?', dep) as | { state?: TaskState } | undefined)?.state)}
  private signal(team?: Team): CoordinationSignal {
    const count = (sql: string) => Number((this.database.get(sql) as { n: number }).n)
    return coordinationSignal(count("SELECT COUNT(*) AS n FROM tasks WHERE state='ready'"),
      count('SELECT COUNT(*) AS n FROM assignments WHERE state IN ' + ACTIVE), team
        ? count('SELECT COUNT(*) AS n FROM assignments WHERE team=? AND state IN ' + ACTIVE)
        : 0, team ? activeMembers(team.members).length : 0)}
  private freeAssignee(team: Team, requested?: string): string | undefined {
    const busy = (agent: string) => Boolean(this.database.get('SELECT id FROM assignments WHERE assignee=? AND state IN ' + ACTIVE, agent))
    const members = activeMembers(team.members)
    if (requested)
      return members.some((member) => member.agent === requested) && !busy(requested) ? requested : undefined
    return members.find((member) => !busy(member.agent))?.agent}
  private promoteReadyTasks(): void {
    for (const row of this.database.all("SELECT id FROM tasks WHERE state='pending'")) {
      const task = this.task(String(row.id))
      if (this.depsDone(task))
        this.database.run("UPDATE tasks SET state='ready' WHERE id=?", task.id)}}
  private claim(row: Record<string, SQLInputValue>): Claim {
    return this.parse(ClaimSchema, {
      id: row.id, assignment: row.assignment, kind: row.kind, scope: row.scope, acquiredAt: row.acquired_at, releasedAt: row.released_at})}
  private assignment(id: string): Assignment {
    const row = this.database.get('SELECT * FROM assignments WHERE id=?', id) as | Record<string, SQLInputValue> | undefined
    requireThat(row, 'INVALID_REQUEST', 'Unknown assignment.')
    const claims = this.database.all('SELECT * FROM claims WHERE assignment=? ORDER BY acquired_at,id', id)
      .map((claim) => this.claim(claim))
    return this.parse(AssignmentSchema, {
      id: row.id, parent: row.parent, task: row.task, featureRevision: row.feature_revision,
      assigner: row.assigner, assignee: row.assignee, team: row.team, goal: row.goal,
      exclusions: json(String(row.exclusions)), acceptance: row.acceptance, state: row.state, createdAt: row.created_at,
      updatedAt: row.updated_at, claims})}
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
  private mutate(actor: string, request: { requestId: string }, guard: () => void, work: () => OrgMutationResult): OrgMutationResult {
    return this.database.transaction(() => {
      guard()
      const replay = this.replay(actor, request)
      if (replay) return replay
      const result = work()
      this.record(actor, request, result)
      return result})}
  private history(team: string, event: string, detail: string, actor: string, request: { requestId: string }): void {
    const seq = Number((this.database.get('SELECT COALESCE(MAX(seq),0)+1 AS n FROM teams_history WHERE team=?', team) as { n: number }).n)
    this.database.run('INSERT INTO teams_history(team,seq,event,detail,actor,request_id,digest,at) VALUES(?,?,?,?,?,?,?,?)', team, seq,
      event, detail, actor, request.requestId, digest(request), Date.now())}
  private phase(assignment: string, phase: string, detail: string, actor: string, request: { requestId: string }): void {
    this.database.run('INSERT INTO assignment_phases(assignment,phase,detail,actor,request_id,digest,at) VALUES(?,?,?,?,?,?,?)',
      assignment, phase, detail, actor, request.requestId, digest(request), Date.now())}
  private phaseCount(assignment: string, phase: string): number {
    return Number((this.database.get('SELECT COUNT(*) AS n FROM assignment_phases WHERE assignment=? AND phase=?',
          assignment, phase) as { n: number }).n)}
  private scope(kind: 'path' | 'shared-resource', scope: string): string {
    if (kind === 'shared-resource') {
      requireThat(SHARED_RESOURCES.includes(scope), 'INVALID_REQUEST', 'Unknown shared resource scope.')
      return scope}
    const value = scope.replaceAll('\\', '/')
    requireThat(!value.startsWith('/') && !/^[A-Za-z]:/.test(value), 'INVALID_REQUEST', 'Claim paths must be project-relative.')
    const normalized = posix.normalize(value).replace(/\/+$/, '')
    requireThat(normalized && normalized !== '.' && normalized !== '..' &&
        !normalized.startsWith('../'), 'INVALID_REQUEST', 'Claim path is outside the canonical project.')
    safePath(this.root, normalized)
    return normalized}
  private claimScopes(input: ClaimInput[]): ClaimInput[] {
    const scopes = new Map<string, ClaimInput>()
    for (const claim of input) {
      const normalized = {
        kind: claim.kind, scope: this.scope(claim.kind, claim.scope)}
      requireThat(!scopes.has(normalized.kind + ':' + normalized.scope), 'INVALID_REQUEST', 'Duplicate claim scope.')
      scopes.set(normalized.kind + ':' + normalized.scope, normalized)}
    return [...scopes.values()]}
  private conflict(a: { kind: string; scope: string }, b: { kind: string; scope: string }): boolean {
    if (a.kind !== b.kind) return false
    if (a.kind === 'shared-resource') return a.scope === b.scope
    return (a.scope === b.scope || a.scope.startsWith(b.scope + '/') || b.scope.startsWith(a.scope + '/'))}
  private assertClaims(claims: ClaimInput[], ignore?: string): void {
    const active = this.database.all('SELECT * FROM claims WHERE released_at IS NULL') as Array<Record<string, SQLInputValue>>
    for (const claim of claims)
      for (const row of active) {
        if (row.assignment === ignore) continue
        requireThat(!this.conflict(claim, {
            kind: String(row.kind), scope: String(row.scope)}), 'CONFLICT', 'Claim conflicts with an active assignment.')}}
  private release(assignment: string): void {
    this.database.run('UPDATE claims SET released_at=? WHERE assignment=? AND released_at IS NULL', Date.now(), assignment)}
  private deps(task: Task, deps: string[]): void {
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
  status() {
    const count = (sql: string) => Number((this.database.get(sql) as { n: number }).n)
    return {
      projectId: this.policy.projectId, blueprintDigest: this.hash || null,
      teams: count('SELECT COUNT(*) AS n FROM teams'), tasks: count('SELECT COUNT(*) AS n FROM tasks'),
      assignments: count('SELECT COUNT(*) AS n FROM assignments'), activeAssignments: count(
        'SELECT COUNT(*) AS n FROM assignments WHERE state IN ' + ACTIVE),
      readyTasks: count("SELECT COUNT(*) AS n FROM tasks WHERE state='ready'")}}
  blueprintSummary() {
    requireThat(this.blueprint, 'DENIED', 'No owner blueprint is active.')
    return blueprintSummary(this.blueprint)}
  teams(request: Extract<Request, { op: 'org.teams' }>) {
    const rows = this.database.all('SELECT id FROM teams WHERE id>? ORDER BY id LIMIT ?', request.after ?? '', request.limit + 1
    ) as Array<{ id: string }>
    const window = rows.slice(0, request.limit)
    return {
      items: window.map((row) => this.team(row.id)), next: rows.length > request.limit ? window.at(-1)!.id : null}}
  tasks(request: Extract<Request, { op: 'org.tasks' }>) {
    const rows = this.database.all('SELECT id FROM tasks WHERE id>? ORDER BY id LIMIT ?', request.after ?? '', request.limit + 1
    ) as Array<{ id: string }>
    const window = rows.slice(0, request.limit)
    return {
      items: window.map((row) => this.task(row.id)), next: rows.length > request.limit ? window.at(-1)!.id : null}}
  readyTasks(request: Extract<Request, { op: 'org.ready' }>) {
    requireThat(this.blueprint, 'DENIED', 'No owner blueprint is active.')
    const rows = this.database.all("SELECT id FROM tasks WHERE state='ready' AND id>? ORDER BY id LIMIT ?",
      request.after ?? '', request.limit + 1) as Array<{ id: string }>
    const window = rows.slice(0, request.limit)
    return {
      items: window.map((row) => {
        const task = this.task(row.id)
        return { ...task, template: taskTemplate(this.blueprint!, task.kind).id }}),
      next: rows.length > request.limit ? window.at(-1)!.id : null}}
  private createTeam(actor: string, request: CreateTeam) {
    return this.mutate(actor, request, () => this.requireCreate(actor, request.template), () => {
        const template = resolveTemplate(this.blueprint!, request.template)
        validateTeamMembers(template, request.members, this.policy, this.blueprint!.caps.maxMembersPerTeam)
        const count = Number((this.database.get('SELECT COUNT(*) AS n FROM teams') as { n: number }).n)
        requireThat(count < this.blueprint!.caps.maxTeams, 'LIMIT', 'Team cap reached.')
        const id = randomUUID(), now = Date.now(), name = request.name ?? request.template + '-' + id.slice(0, 8)
        requireThat(!this.database.get('SELECT id FROM teams WHERE lower(name)=lower(?)', name), 'CONFLICT', 'Team name is already used.')
        this.database.run('INSERT INTO teams(id,template,name,topology_json,state,blueprint_digest,created_at) VALUES(?,?,?,?,?,?,?)',
          id, request.template, name, JSON.stringify(template.topology), 'forming', this.hash, now)
        for (const member of request.members)
          this.database.run('INSERT INTO team_members(team,agent,role,profile,joined_at) VALUES(?,?,?,?,?)', id, member.agent,
            member.role, member.profile ?? null, now)
        assertTeamTransition('forming', 'active')
        this.database.run('UPDATE teams SET state=? WHERE id=?', 'active', id)
        const team = this.team(id)
        const recorded = this.launchService.recordCreate(actor, team, request.template, request.members, request.launch)
        this.history(id, 'created', request.reason, actor, request)
        return {
          accepted: true, op: 'team.create', id, team,
          intent: recorded.intent,...(recorded.launches.length ? { launches: recorded.launches } : {})}}) as {
      accepted: true
      op: 'team.create'
      id: string
      team: Team
      intent: string
      launches?: Launch[]}}
  private scaleTeam(actor: string, request: ScaleTeam) {
    return this.mutate(actor, request, () => this.requireScale(actor), () => {
        requireThat(Boolean(request.add) !== Boolean(request.remove), 'INVALID_REQUEST', 'team.scale requires exactly one add or remove.')
        const team = this.team(request.team)
        const template = resolveTemplate(this.blueprint!, team.template)
        const action = request.add ? { kind: 'add' as const, member: request.add } : { kind: 'remove' as const, agent: request.remove! }
        validateScale(team, template, action, this.policy, this.blueprint!.caps.maxMembersPerTeam)
        const now = Date.now()
        if (request.add) {
          const existing = this.database.get('SELECT role,profile FROM team_members WHERE team=? AND agent=?', team.id, request.add.agent
          ) as { role: string; profile: string | null } | undefined
          if (existing) {
            requireThat(existing.role === request.add.role && existing.profile === (request.add.profile ?? null), 'CONFLICT',
              'A removed member cannot rejoin with a different role or profile.')
            this.database.run('UPDATE team_members SET left_at=NULL WHERE team=? AND agent=?', team.id, request.add.agent)} else
            this.database.run('INSERT INTO team_members(team,agent,role,profile,joined_at) VALUES(?,?,?,?,?)', team.id, request.add.agent,
              request.add.role, request.add.profile ?? null, now)} else {
          const active = this.database.get('SELECT id FROM assignments WHERE assignee=? AND state IN ' + ACTIVE,
            request.remove!) as { id: string } | undefined
          requireThat(!active, 'CONFLICT', 'Cannot remove a member with an active assignment.')
          this.database.run('UPDATE team_members SET left_at=? WHERE team=? AND agent=? AND left_at IS NULL', now, team.id,
            request.remove!)}
        requireThat(!(request.remove && request.launch), 'INVALID_REQUEST', 'team.scale launch applies only to an added member.')
        const updated = this.team(team.id)
        const recorded = request.add && request.launch ? this.launchService.recordScale(actor, updated, team.template, request.add, true
              ) : undefined
        this.history(team.id, request.add ? 'scale_add' : 'scale_remove', request.reason, actor, request)
        return {
          accepted: true, op: 'team.scale', id: team.id, team: updated,
          ...(recorded ? { intent: recorded.intent } : {}),...(recorded?.launches.length ? { launches: recorded.launches } : {})}}) as {
      accepted: true
      op: 'team.scale'
      id: string
      team: Team
      intent?: string
      launches?: Launch[]}}
  private simpleTeam(actor: string, request: Extract<Request, { op: 'team.drain' | 'team.retire' }>) {
    return this.mutate(actor, request, () => this.requireRetire(actor), () => {
        const team = this.team(request.team)
        const template = resolveTemplate(this.blueprint!, team.template)
        if (request.op === 'team.drain') {
          assertTeamTransition(team.state, 'draining')
          this.database.run('UPDATE teams SET state=?,drained_at=? WHERE id=?', 'draining', Date.now(), team.id)
          this.history(team.id, 'drained', 'explicit drain', actor, request)} else {
          assertTeamTransition(team.state, 'retired')
          requireThat(!this.database.get('SELECT id FROM assignments WHERE team=? AND state IN ' + ACTIVE, team.id
            ), 'CONFLICT', 'Retirement requires zero active assignments.')
          this.launchService.assertRetirable(team.id)
          if (template.retirePolicy.mode === 'owner')
            requireThat(this.isOwner(actor), 'DENIED', 'This template requires the owner path to retire.')
          this.database.run('UPDATE teams SET state=?,retired_at=? WHERE id=?', 'retired', Date.now(), team.id)
          const closed = this.terminations.close(actor, request, team.id)
          this.history(team.id, 'retired', 'zero active assignments; closed ' + closed.panes.length +
            ' pane(s) and ' + closed.tabs.length + ' tab(s)', actor, request)}
        return {
          accepted: true, op: request.op, id: team.id, team: this.team(team.id)}}) as AnyTeam}
  private createTask(actor: string, request: Extract<Request, { op: 'task.create' }>) {
    return this.mutate(actor, request, () => this.requireDispatch(actor), () => {
        requireThat(this.blueprint!.taskKinds[request.kind], 'INVALID_REQUEST', 'Unknown task kind.')
        const id = randomUUID()
        const draft = this.parse(TaskSchema, {
          id, feature: request.feature, kind: request.kind, deps: request.deps,
          body: request.body, state: 'pending', createdAt: Date.now()})
        this.deps(draft, request.deps)
        this.database.run('INSERT INTO tasks(id,feature,kind,deps_json,body,state,created_at) VALUES(?,?,?,?,?,?,?)', id, request.feature,
          request.kind, JSON.stringify(request.deps), request.body, this.depsDone(draft) ? 'ready' : 'pending', Date.now())
        return { accepted: true, op: 'task.create', id, task: this.task(id) }}
    ) as { accepted: true; op: 'task.create'; id: string; task: Task }}
  private taskDeps(actor: string, request: Extract<Request, { op: 'task.deps' }>) {
    return this.mutate(actor, request, () => this.requireDispatch(actor), () => {
        const task = this.task(request.task)
        requireThat(task.state === 'pending' || task.state === 'ready', 'CONFLICT', 'Task dependencies are frozen after dispatch.')
        this.deps(task, request.deps)
        this.database.run('UPDATE tasks SET deps_json=?,state=? WHERE id=?', JSON.stringify(request.deps), dependenciesDone(
            request.deps, (dep) => (this.database.get('SELECT state FROM tasks WHERE id=?', dep) as
                  | { state?: TaskState } | undefined)?.state) ? 'ready' : 'pending', task.id)
        return {
          accepted: true, op: 'task.deps', id: task.id, task: this.task(task.id)
        }}) as { accepted: true; op: 'task.deps'; id: string; task: Task }}
  private featurePlan(actor: string, request: Extract<Request, { op: 'feature.plan' }>) {
    return this.mutate(actor, request, () => this.requireDispatch(actor), () => {
        const refs = new Map<string, string>()
        for (const entry of request.tasks) {
          requireThat(!refs.has(entry.ref) && !this.database.get('SELECT id FROM tasks WHERE id=?', entry.ref), 'INVALID_REQUEST',
            'Plan refs must be unique and must not reuse task IDs.')
          requireThat(this.blueprint!.taskKinds[entry.kind], 'INVALID_REQUEST', 'Unknown task kind.')
          requireThat(new Set(entry.deps).size === entry.deps.length, 'INVALID_REQUEST', 'Duplicate task dependency.')
          refs.set(entry.ref, randomUUID())}
        const drafts = request.tasks.map((entry) => ({
          id: refs.get(entry.ref)!, entry, deps: entry.deps.map((dep) => {
            requireThat(dep !== entry.ref, 'INVALID_REQUEST', 'A task cannot depend on itself.')
            const local = refs.get(dep)
            if (local) return local
            requireThat(this.database.get('SELECT id FROM tasks WHERE id=?', dep), 'INVALID_REQUEST', 'Unknown task dependency.')
            return dep})}))
        const now = Date.now()
        for (const item of drafts)
          this.database.run('INSERT INTO tasks(id,feature,kind,deps_json,body,state,created_at) VALUES(?,?,?,?,?,?,?)',
            item.id, request.feature, item.entry.kind, JSON.stringify(item.deps), item.entry.body, 'pending', now)
        for (const item of drafts) this.deps(this.task(item.id), item.deps)
        for (const item of drafts) {
          const task = this.task(item.id)
          this.database.run('UPDATE tasks SET state=? WHERE id=?', this.depsDone(task) ? 'ready' : 'pending', task.id)}
        return {
          accepted: true, op: 'feature.plan', id: request.feature, tasks: drafts.map((item) => this.task(item.id))
        }}) as { accepted: true; op: 'feature.plan'; id: string; tasks: Task[] }}
  private createAssignment(actor: string, request: Extract<Request, { op: 'assign' }> | Dispatch, team: Team,
    override?: string): Assignment {
    const task = this.task(request.task)
    requireThat(task.state === 'ready', 'CONFLICT', 'Only a ready task can be assigned.')
    const template = dispatchTemplate(this.blueprint!, team, task.kind)
    const claims = this.claimScopes(request.claims)
    requireThat(claims.length <= this.blueprint!.caps.maxClaimsPerAssignment, 'LIMIT', 'Claim limit exceeded.')
    const active = Number((this.database.get('SELECT COUNT(*) AS n FROM assignments WHERE state IN ' + ACTIVE) as { n: number }).n)
    requireThat(active < this.blueprint!.caps.maxActiveAssignments, 'LIMIT', 'Active assignment cap reached.')
    const members = activeMembers(team.members)
    const assignee = override ?? request.assignee ?? leadMember(team.members).agent
    requireThat(members.some((member) => member.agent === assignee), 'DENIED', 'Assignee is not an active team member.')
    requireThat(!this.database.get('SELECT id FROM assignments WHERE assignee=? AND state IN ' + ACTIVE, assignee
      ), 'CONFLICT', 'Worker already has an unfinished incoming assignment.')
    requireThat(Number((this.database.get(
            'SELECT COUNT(*) AS n FROM assignments WHERE team=? AND state IN ' + ACTIVE, team.id) as { n: number }
        ).n) < template.bounds.maxConcurrentAssignments, 'LIMIT', 'Team concurrency cap reached.')
    if (request.parent)
      requireThat(this.database.get('SELECT id FROM assignments WHERE id=?', request.parent),
        'INVALID_REQUEST', 'Unknown parent assignment.')
    this.assertClaims(claims)
    const id = randomUUID(), now = Date.now()
    const deadlineMs = 'deadlineMs' in request ? request.deadlineMs : undefined
    const revision = digest({
      task: task.id, feature: task.feature, kind: task.kind, body: task.body, deps: task.deps})
    this.database.run(
      `INSERT INTO assignments(id,parent,task,feature_revision,assigner,assignee,team,goal,exclusions,acceptance,state,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, request.parent ?? null, task.id, revision, actor, assignee, team.id,
      request.goal, JSON.stringify(request.exclusions), request.acceptance, 'assigned', now, now)
    for (const claim of claims)
      this.database.run('INSERT INTO claims(id,assignment,kind,scope,acquired_at) VALUES(?,?,?,?,?)', randomUUID(), id,
        claim.kind, claim.scope, now)
    this.database.run("UPDATE tasks SET state='assigned' WHERE id=?", task.id)
    this.phase(id, 'assigned', request.goal, actor, request)
    this.expectations.onAssign(actor, id, now, deadlineMs)
    return this.assignment(id)}
  private assign(actor: string, request: Extract<Request, { op: 'assign' }>) {
    return this.mutate(actor, request, () => this.requireAssign(actor), () => {
        const assignment = this.createAssignment(actor, request, this.team(request.team))
        return { accepted: true, op: 'assign', id: assignment.id, assignment }}
    ) as { accepted: true; op: 'assign'; id: string; assignment: Assignment }}
  private proposeCreation(actor: string, request: Dispatch, task: Task, selection: ReturnType<typeof selectDispatchTeam>): TeamProposal {
    const template = taskTemplate(this.blueprint!, task.kind)
    this.requireCreate(actor, template.id)
    const existing = this.database.get(`SELECT t.id,t.template,t.created_at,ci.id AS intent_id,ci.members_json FROM teams t
      JOIN creation_intents ci ON ci.team=t.id WHERE t.state='proposed' AND t.template=? ORDER BY t.created_at,t.id LIMIT 1`, template.id
    ) as | {
          id: string
          template: string
          created_at: number
          intent_id: string
          members_json: string} | undefined
    const signal = this.signal()
    if (existing)
      return {
        kind: 'creation', team: existing.id, template: existing.template, intent: existing.intent_id,
        evidence: 'existing creation intent for template ' + existing.template, signal, createdAt: existing.created_at, members: this.parse(
          TeamProposalSchema.shape.members, json(existing.members_json))}
    const members = suggestMembers(template, this.policy, teamOccupants(this.allTeams()))
    validateTeamMembers(template, members, this.policy, this.blueprint!.caps.maxMembersPerTeam)
    const count = Number((this.database.get('SELECT COUNT(*) AS n FROM teams') as { n: number }).n)
    requireThat(count < this.blueprint!.caps.maxTeams, 'LIMIT', 'Team cap reached.')
    const id = randomUUID(), now = Date.now()
    const evidence = 'dispatch task ' + task.id + ' kind ' +
      task.kind + ' matched template ' + template.id + '; no active capacity; draining=' +
      selection.draining.length + '; at-capacity=' + selection.atCapacity.length
    this.database.run('INSERT INTO teams(id,template,name,topology_json,state,blueprint_digest,created_at) VALUES(?,?,?,?,?,?,?)',
      id, template.id, template.id + '-' + id.slice(0, 8), JSON.stringify(template.topology), 'proposed', this.hash, now)
    const intent = randomUUID()
    this.database.run(
      'INSERT INTO creation_intents(id,team,template,members_json,proposed_by,state,reconciled_outcome) VALUES(?,?,?,?,?,?,?)', intent,
      id, template.id, JSON.stringify(members), actor, 'proposed', null)
    this.history(id, 'proposed', evidence, actor, request)
    return {
      kind: 'creation', team: id, template: template.id, intent, evidence, members, signal, createdAt: now}}
  private dispatch(actor: string, request: Dispatch) {
    return this.mutate(actor, request, () => {
        this.requireDispatch(actor)
        this.requireAssign(actor)}, () => {
        const task = this.task(request.task)
        requireThat(task.state === 'ready', 'CONFLICT', 'Only a ready task can be dispatched.')
        requireThat(this.depsDone(task), 'CONFLICT', 'Task dependencies are not all done.')
        taskTemplate(this.blueprint!, task.kind)
        const counts = new Map<string, number>()
        for (const row of this.database.all('SELECT team, COUNT(*) AS n FROM assignments WHERE state IN ' + ACTIVE + ' GROUP BY team'))
          counts.set(String(row.team), Number(row.n))
        const selection = selectDispatchTeam(matchTeams(this.blueprint!, task, this.allTeams(), counts))
        for (const candidate of selection.reusable) {
          const assignee = this.freeAssignee(candidate.team, request.assignee)
          if (!assignee) continue
          const assignment = this.createAssignment(actor, request, candidate.team, assignee)
          return { accepted: true, op: 'dispatch', id: assignment.id, assignment }}
        requireThat(!request.assignee, 'DENIED', 'Assignee is not free on an active matching team.')
        const proposal = this.proposeCreation(actor, request, task, selection)
        return {
          accepted: true, op: 'dispatch', id: proposal.team!, proposal, intent: proposal.intent}}) as {
      accepted: true
      op: 'dispatch'
      id: string
      assignment?: Assignment
      proposal?: TeamProposal
      intent?: string}}
  private proposeTeam(actor: string, request: Extract<Request, { op: 'team.propose' }>) {
    return this.mutate(actor, request, () => this.requireCreate(actor, request.template), () => {
        const template = resolveTemplate(this.blueprint!, request.template)
        validateTeamMembers(template, request.members, this.policy, this.blueprint!.caps.maxMembersPerTeam)
        const count = Number((this.database.get('SELECT COUNT(*) AS n FROM teams') as { n: number }).n)
        requireThat(count < this.blueprint!.caps.maxTeams, 'LIMIT', 'Team cap reached.')
        requireThat(!this.database.get("SELECT id FROM teams WHERE state='proposed' AND template=?", request.template
          ), 'LIMIT', 'A creation intent is already proposed for this template.')
        const id = randomUUID(), now = Date.now(), name = request.name ?? request.template + '-' + id.slice(0, 8)
        requireThat(!this.database.get('SELECT id FROM teams WHERE lower(name)=lower(?)', name), 'CONFLICT', 'Team name is already used.')
        this.database.run('INSERT INTO teams(id,template,name,topology_json,state,blueprint_digest,created_at) VALUES(?,?,?,?,?,?,?)',
          id, request.template, name, JSON.stringify(template.topology), 'proposed', this.hash, now)
        const intent = randomUUID()
        this.database.run(
          'INSERT INTO creation_intents(id,team,template,members_json,proposed_by,state,reconciled_outcome) VALUES(?,?,?,?,?,?,?)', intent,
          id, request.template, JSON.stringify(request.members), actor, 'proposed', null)
        this.history(id, 'proposed', request.reason, actor, request)
        const proposal: TeamProposal = {
          kind: 'creation', team: id, template: request.template, intent,
          evidence: request.reason, members: request.members, signal: this.signal(), createdAt: now}
        return {
          accepted: true, op: 'team.propose', id, team: this.team(id), intent, proposal}}) as {
      accepted: true
      op: 'team.propose'
      id: string
      team: Team
      intent: string
      proposal: TeamProposal}}
  private proposeChange(actor: string, request: Extract<Request, { op: 'team.propose-change' }>) {
    return this.mutate(actor, request, () => request.action === 'scale' ? this.requireScale(actor) : this.requireRetire(actor), () => {
        const team = this.team(request.team)
        const template = resolveTemplate(this.blueprint!, team.template)
        if (request.action === 'scale') {
          requireThat(team.state === 'active', 'CONFLICT', 'Only an active team can propose scale.')
          requireThat(activeMembers(team.members).length <
              Math.min(template.bounds.maxMembers, this.blueprint!.caps.maxMembersPerTeam),
            'LIMIT', 'Template member cap already reached.')} else if (request.action === 'drain') {
          requireThat(team.state === 'active', 'CONFLICT', 'Only an active team can propose drain.')} else
          requireThat(team.state === 'draining', 'CONFLICT', 'Only a draining team can propose retire.')
        this.history(team.id, request.action + '_proposed', request.evidence, actor, request)
        const proposal: TeamProposal = {
          kind: request.action, team: team.id, template: team.template, evidence: request.evidence,
          members: [], signal: this.signal(team), createdAt: Date.now()}
        return { accepted: true, op: 'team.propose-change', id: team.id, proposal }}) as {
      accepted: true
      op: 'team.propose-change'
      id: string
      proposal: TeamProposal}}
  private report(actor: string, request: Extract<Request, { op: 'report' }>) {
    const initial = this.assignment(request.assignment)
    requireThat(actor === initial.assignee, 'DENIED', 'Only the assignee may report this assignment.')
    return this.mutate(actor, request, () => {}, () => {
        const assignment = this.assignment(request.assignment)
        requireThat(assignment.state === 'assigned', 'CONFLICT', 'Assignment is not awaiting a report.')
        const team = this.team(assignment.team)
        const template = resolveTemplate(this.blueprint!, team.template)
        assertReportAllowed({
          topology: template.topology, members: team.members, actor, reportCount: this.phaseCount(assignment.id, 'reported'),
          capRounds: this.blueprint!.caps.meshMaxRounds})
        this.database.run("UPDATE assignments SET state='reported',updated_at=? WHERE id=?", Date.now(), assignment.id)
        this.phase(assignment.id, 'reported', request.evidence, actor, request)
        this.expectations.onReport(assignment.id, assignment.assignee, Date.now())
        return {
          accepted: true, op: 'report', id: assignment.id, assignment: this.assignment(assignment.id)
        }}) as { accepted: true; op: 'report'; id: string; assignment: Assignment }}
  private finalize(actor: string, request: Extract<Request, { op: 'finalize' }>) {
    const initial = this.assignment(request.assignment)
    requireThat(actor === initial.assigner, 'DENIED', 'Only the assigner may finalize this assignment.')
    return this.mutate(actor, request, () => {}, () => {
        const assignment = this.assignment(request.assignment)
        if (assignment.state === 'completion_sent') {
          requireThat(request.decision === 'accept', 'CONFLICT', 'Completion can only be acknowledged with accept.')
          this.database.run("UPDATE assignments SET state='completed',updated_at=? WHERE id=?", Date.now(), assignment.id)
          this.release(assignment.id)
          this.database.run("UPDATE tasks SET state='done' WHERE id=?", assignment.task)
          this.promoteReadyTasks()
          this.phase(assignment.id, 'completed', 'assigner accepted completion', actor, request)
          this.expectations.onCompleted(assignment.id, Date.now())
          return {
            accepted: true, op: 'finalize', id: assignment.id, assignment: this.assignment(assignment.id)}}
        requireThat(assignment.state === 'reported', 'CONFLICT', 'Assignment is not awaiting a decision.')
        const team = this.team(assignment.team)
        const template = resolveTemplate(this.blueprint!, team.template)
        assertFinalizeAllowed({
          topology: template.topology, members: team.members, actor, reportCount: this.phaseCount(assignment.id, 'reported'),
          capRounds: this.blueprint!.caps.meshMaxRounds})
        this.database.run("UPDATE assignments SET state='finalized',updated_at=? WHERE id=?", Date.now(), assignment.id)
        this.phase(assignment.id, 'finalized', request.decision, actor, request)
        this.expectations.onFinalize(assignment.id, assignment.assigner, Date.now())
        return {
          accepted: true, op: 'finalize', id: assignment.id, assignment: this.assignment(assignment.id)
        }}) as { accepted: true; op: 'finalize'; id: string; assignment: Assignment }}
  private complete(actor: string, request: Extract<Request, { op: 'complete' }>) {
    const initial = this.assignment(request.assignment)
    requireThat(actor === initial.assignee, 'DENIED', 'Only the assignee may complete this assignment.')
    return this.mutate(actor, request, () => {}, () => {
        const assignment = this.assignment(request.assignment)
        requireThat(assignment.state === 'finalized', 'CONFLICT', 'Assignment is not finalized for completion.')
        this.database.run("UPDATE assignments SET state='completion_sent',updated_at=? WHERE id=?", Date.now(), assignment.id)
        this.phase(assignment.id, 'completion_sent', request.evidence, actor, request)
        this.expectations.onComplete(assignment.id, assignment.assignee, Date.now())
        return {
          accepted: true, op: 'complete', id: assignment.id, assignment: this.assignment(assignment.id)
        }}) as { accepted: true; op: 'complete'; id: string; assignment: Assignment }}
  private fail(actor: string, request: Extract<Request, { op: 'fail' }>) {
    const initial = this.assignment(request.assignment)
    requireThat(actor === initial.assigner || actor === initial.assignee, 'DENIED', 'Only an accountable actor may fail this assignment.')
    return this.mutate(actor, request, () => {}, () => {
        const assignment = this.assignment(request.assignment)
        requireThat(!TERMINAL_ASSIGNMENT_STATES.includes(assignment.state), 'CONFLICT', 'Assignment is already terminal.')
        this.database.run('UPDATE assignments SET state=?,updated_at=? WHERE id=?', request.outcome, Date.now(), assignment.id)
        this.release(assignment.id)
        this.database.run('UPDATE tasks SET state=? WHERE id=?', request.outcome, assignment.task)
        this.phase(assignment.id, request.outcome, request.reason, actor, request)
        this.expectations.onClose(assignment.id, Date.now())
        return {
          accepted: true, op: 'fail', id: assignment.id, assignment: this.assignment(assignment.id)
        }}) as { accepted: true; op: 'fail'; id: string; assignment: Assignment }}
  execute(actor: string, request: Request) {
    this.assertCurrent()
    switch (request.op) {
      case 'org.status': return { ok: true, ...this.status() }
      case 'org.blueprint': return { ok: true, ...this.blueprintSummary() }
      case 'org.teams': return { ok: true, ...this.teams(request) }
      case 'org.tasks': return { ok: true, ...this.tasks(request) }
      case 'org.ready': return { ok: true, ...this.readyTasks(request) }
      case 'org.launches': return { ok: true, ...this.launchService.page(request) }
      case 'team.create': return { ok: true, result: this.createTeam(actor, request) }
      case 'team.scale': return { ok: true, result: this.scaleTeam(actor, request) }
      case 'team.drain': case 'team.retire': return { ok: true, result: this.simpleTeam(actor, request) }
      case 'team.propose': return { ok: true, result: this.proposeTeam(actor, request) }
      case 'team.propose-change': return { ok: true, result: this.proposeChange(actor, request) }
      case 'team.launch': return { ok: true, result: this.launchService.launch(actor, request) }
      case 'team.reconcile': return { ok: true, result: this.launchService.reconcile(actor, request) }
      case 'task.create': return { ok: true, result: this.createTask(actor, request) }
      case 'task.deps': return { ok: true, result: this.taskDeps(actor, request) }
      case 'feature.plan': return { ok: true, result: this.featurePlan(actor, request) }
      case 'dispatch': return { ok: true, result: this.dispatch(actor, request) }
      case 'assign': return { ok: true, result: this.assign(actor, request) }
      case 'report': return { ok: true, result: this.report(actor, request) }
      case 'finalize': return { ok: true, result: this.finalize(actor, request) }
      case 'complete': return { ok: true, result: this.complete(actor, request) }
      case 'fail': return { ok: true, result: this.fail(actor, request) }
      default: throw new ManifoldError('INVALID_REQUEST', 'Not an organization operation.')}}}
