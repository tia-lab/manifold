import type { OrgCore } from './core.ts'
import { ACTIVE, parseStoredJson } from './core.ts'
import { requireThat } from '../../errors.ts'
import { taskTemplate, teamsBlueprintSummary as summary } from '../../teams-blueprint.ts'
import type { Task, TaskState } from '../../types/org.ts'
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
  return rows.map((row, index) => {
    const blockedBy = dependencyIds[index].flatMap(dep => {
      const state = states.get(dep)
      return state === 'failed' || state === 'cancelled' ? [{ task: dep, state }] : []
    }).sort((a, b) => a.task < b.task ? -1 : a.task > b.task ? 1 : 0)
    return host.parse(TaskSchema, {
      id: row.id, feature: row.feature, kind: row.kind, deps: parsedDependencies[index],
      body: row.body, state: row.state, createdAt: row.created_at, blockedBy,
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
  return {
    items: window.map((row) => host.team(row.id)), next: rows.length > request.limit ? window.at(-1)!.id : null}}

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
