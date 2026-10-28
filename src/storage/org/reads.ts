import type { OrgCore } from './core.ts'
import { readAssignment, nextAction } from './assignment-reads.ts'
import { seatAgents, unreconciledAgents } from '../seats.ts'
import { converger } from '../../teams.ts'
import { roomSummary } from '../rooms.ts'
import { ACTIVE, parseStoredJson } from './core.ts'
import { requireThat } from '../../errors.ts'
import { resolveTemplate, taskTemplate, teamsBlueprintSummary as summary } from '../../teams-blueprint.ts'
import type { Permission, Task, TaskState } from '../../types/org.ts'
import { TaskSchema } from '../../types/org.ts'
import type { Request } from '../../types/protocol.ts'

type TaskRow = {
  id: string; feature: string; kind: string; deps_json: string; body: string;
  state: TaskState; created_at: number;
}

// Pages resolve all dependency states in one set-based query rather than one
// database.get per dependency. A 50-item page therefore stays at two statements
// even when every task lists 64 dependencies.
function taskRows(host: OrgCore, rows: TaskRow[]): Task[] {
  if (rows.length === 0) return []
  const parsedDependencies = rows.map(row => parseStoredJson(String(row.deps_json)))
  const dependencyIds = parsedDependencies.map(value => Array.isArray(value)
    ? value.filter((dep): dep is string => typeof dep === 'string') : [])
  const allDependencies = new Set(dependencyIds.flat())
  const states = new Map<string, TaskState>()
  if (allDependencies.size > 0) {
    const placeholders = rows.map(() => '?').join(',')
    const dependencyRows = host.database.all(
      `SELECT d.id AS id,d.state AS state FROM tasks d WHERE d.id IN (
         SELECT j.value FROM tasks t, json_each(t.deps_json) j WHERE t.id IN (${placeholders})
       )`, ...rows.map(row => row.id)) as Array<{ id: string; state: TaskState }>
    for (const dependency of dependencyRows) states.set(String(dependency.id), dependency.state)
  }
  const placeholdersForTasks = rows.map(() => '?').join(',')
  const owners = new Map<string, string>()
  for (const row of host.database.all('SELECT task,assignee FROM assignments WHERE state IN ' + ACTIVE +
    ' AND task IN (' + placeholdersForTasks + ') ORDER BY rowid', ...rows.map(row => row.id)) as Array<{ task?: string; assignee?: string }>)
    if (row.task && row.assignee) owners.set(String(row.task), String(row.assignee))
  return rows.map((row, index) => {
    const blockedBy = dependencyIds[index].flatMap(dep => {
      const state = states.get(dep)
      return state === 'failed' || state === 'cancelled' ? [{ task: dep, state }] : []
    }).sort((a, b) => a.task < b.task ? -1 : a.task > b.task ? 1 : 0)
    return host.parse(TaskSchema, {
      id: row.id, feature: row.feature, kind: row.kind, deps: parsedDependencies[index],
      body: row.body, state: row.state, assignee: owners.get(String(row.id)) ?? null,
      waitingOn: dependencyIds[index].filter(dep => states.get(dep) !== 'done').sort(), createdAt: row.created_at, blockedBy,
    })
  })
}

export function status(host: OrgCore) {
  const count = (sql: string) => Number((host.database.get(sql) as { n: number }).n)
  return {
    projectId: host.policy.projectId, blueprintDigest: host.hash || null,
    teams: count('SELECT COUNT(*) AS n FROM teams'), tasks: count('SELECT COUNT(*) AS n FROM tasks'),
    assignments: count('SELECT COUNT(*) AS n FROM assignments'), activeAssignments: count(
      'SELECT COUNT(*) AS n FROM assignments WHERE state IN ' + ACTIVE),
    readyTasks: count("SELECT COUNT(*) AS n FROM tasks WHERE state='ready'")}}

export function blueprintSummary(host: OrgCore) {
  requireThat(host.teamsBlueprint, 'DENIED', 'No owner blueprint is active.')
  return summary(host.teamsBlueprint!)}

export function teamPage(host: OrgCore, request: Extract<Request, { op: 'org.teams' }>) {
  const rows = host.database.all('SELECT id FROM teams WHERE id>? ORDER BY id LIMIT ?', request.after ?? '', request.limit + 1
  ) as Array<{ id: string }>
  const window = rows.slice(0, request.limit)
  const ids = window.map(row => String(row.id))
  const counts = new Map<string, number>()
  if (ids.length) {
    const placeholders = ids.map(() => '?').join(',')
    for (const row of host.database.all('SELECT team,COUNT(*) AS n FROM assignments WHERE state IN ' + ACTIVE +
      ' AND team IN (' + placeholders + ') GROUP BY team', ...ids) as Array<{ team?: string; n?: number }>)
      counts.set(String(row.team), Number(row.n ?? 0))
  }
  return {
    items: window.map((row) => {
      const team = host.team(row.id)
      const max = host.teamsBlueprint ?
        resolveTemplate(host.teamsBlueprint, team.template).bounds.maxConcurrentAssignments : 0
      return { ...team, room: roomSummary(host.database, row.id),
        assignmentCapacity: { active: counts.get(String(team.id)) ?? 0, max } }
    }),
    next: rows.length > request.limit ? window.at(-1)!.id : null}}

export function taskPage(host: OrgCore, request: Extract<Request, { op: 'org.tasks' }>) {
  const rows = host.database.all('SELECT * FROM tasks WHERE id>? ORDER BY id LIMIT ?', request.after ?? '', request.limit + 1
  ) as TaskRow[]
  const window = rows.slice(0, request.limit)
  return {
    items: taskRows(host, window), next: rows.length > request.limit ? window.at(-1)!.id : null}}

export function readyTaskPage(host: OrgCore, request: Extract<Request, { op: 'org.ready' }>) {
  requireThat(host.teamsBlueprint, 'DENIED', 'No owner blueprint is active.')
  const rows = host.database.all(
    "SELECT * FROM tasks WHERE state='ready' AND id>? ORDER BY id LIMIT ?",
    request.after ?? '', request.limit + 1) as TaskRow[]
  const window = rows.slice(0, request.limit)
  return {
    items: taskRows(host, window).map(task => ({ ...task, template: taskTemplate(host.teamsBlueprint!, task.kind).id })),
    next: rows.length > request.limit ? window.at(-1)!.id : null}}

// One self-describe call: who am I, what may I do, what is mine, what is left.
export function whoami(host: OrgCore, actor: string) {
  const role = host.agentRole(actor)
  const humanFacing = role === host.policy.humanFacingRole
  const permission: Permission | undefined = host.teamsBlueprint?.permissions[role]
  const caps = host.teamsBlueprint?.caps
  const activeStates = "('proposed','forming','active','draining')"
  const teams = host.database.all(
    'SELECT t.id,t.template,t.name,t.state,t.topology_json,m.role AS my_role FROM teams t' +
    ' JOIN team_members m ON m.team=t.id WHERE m.agent=? AND m.left_at IS NULL AND t.state IN ' + activeStates +
    ' ORDER BY t.id', actor)
  const assignments = host.database.all(
    "SELECT id FROM assignments WHERE state IN ('assigned','reported','finalized','completion_sent')" +
    ' AND (assigner=? OR assignee=?) ORDER BY id LIMIT 20', actor, actor)
  const seats = seatAgents(host.database)
  const owned = Number((host.database.get(
    'SELECT COUNT(*) AS n FROM teams WHERE created_by=? AND state IN ' + activeStates, actor) as { n: number }).n)
  const active = Number((host.database.get(
    'SELECT COUNT(*) AS n FROM teams WHERE state IN ' + activeStates) as { n: number }).n)
  const convergerOf = (json: unknown): string | undefined => {
    try { return converger(JSON.parse(String(json))) } catch { return undefined }
  }
  const roomRows = host.database.all(
    'SELECT r.id,r.team,r.closed_at FROM rooms r WHERE r.team IN (' +
    'SELECT team FROM team_members WHERE agent=? AND left_at IS NULL) UNION ' +
    'SELECT r.id,r.team,r.closed_at FROM room_readers rr JOIN rooms r ON r.id=rr.room ' +
    'WHERE rr.agent=? AND rr.revoked_at IS NULL ORDER BY id', actor, actor
  ) as Array<{ id?: string; team?: string; closed_at?: number | null }>;
  const roomAccessRows = host.database.all(
    'SELECT r.id,r.team,r.closed_at,t.name AS team_name FROM rooms r JOIN teams t ON t.id=r.team ORDER BY r.id'
  ) as Array<{ id?: string; team?: string; closed_at?: number | null; team_name?: string }>;
  const requestedRooms = new Set<string>();
  for (const row of host.database.all(
    'SELECT result FROM room_operations WHERE actor=?', actor) as Array<{ result?: string }>) {
    try {
      const result = JSON.parse(String(row.result ?? '{}')) as { op?: string; room?: string };
      if (result.op === 'room.request' && result.room) requestedRooms.add(String(result.room));
    } catch { /* ignore historical malformed receipt; room read still works */ }
  }
  const roomAccess = roomAccessRows.map(row => {
    const id = String(row.id), team = String(row.team);
    const member = host.database.get('SELECT 1 AS ok FROM team_members WHERE team=? AND agent=? AND left_at IS NULL', team, actor);
    const granted = host.database.get('SELECT 1 AS ok FROM room_readers WHERE room=? AND agent=? AND revoked_at IS NULL', id, actor);
    const access = humanFacing ? 'owner' : member ? 'member' : granted ? 'granted' :
      requestedRooms.has(id) ? 'requested' : 'none';
    return { id, team, teamName: String(row.team_name), closedAt: row.closed_at == null ? null : Number(row.closed_at), access };
  });
  return {
    agent: actor, role, humanFacing,
    permissions: {
      mayAssign: permission?.mayAssign ?? false,
      mayDispatch: permission?.mayDispatch ?? false,
      composeTemplates: permission?.compose?.templates ?? [],
      composeTopologies: permission?.compose?.topologies ?? null,
      scaleTemplates: permission?.scale?.templates ?? [],
      scaleScope: permission?.scale?.scope ?? 'none',
      retireOwn: permission?.retireOwn ?? 'none',
    },
    teams: teams.map(row => ({
      id: String(row.id), template: String(row.template), name: String(row.name), state: String(row.state),
      role: String(row.my_role), converger: String(row.my_role) === convergerOf(row.topology_json),
    })),
    rooms: roomRows.map(row => ({
      id: String(row.id), team: String(row.team), closedAt: row.closed_at == null ? null : Number(row.closed_at),
    })),
    roomAccess,
    assignments: assignments.map(row => {
      const assignment = readAssignment(host.database, String(row.id))
      return { ...assignment, nextAction: nextAction(assignment, actor) }
    }),
    capacity: {
      teams: { active, max: caps?.maxTeams ?? null },
      // The human-facing authority is bounded by the global cap, not the per-owner quota.
      owned: humanFacing ? null : { active: owned, max: caps?.maxTeamsPerOwner ?? null },
      seats: { committed: seats.size, max: host.limits.maxActiveAttempts,
        reserved: humanFacing ? host.limits.reservedAttempts : 0 },
      unreconciled: unreconciledAgents(host.database),
    },
  }
}
