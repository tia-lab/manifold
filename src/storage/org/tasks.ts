import { randomUUID } from 'node:crypto'
import { requireThat } from '../../errors.ts'
import { dependenciesDone } from '../../coordination.ts'
import type { Task, TaskState } from '../../types/org.ts'
import { TaskSchema } from '../../types/org.ts'
import type { Request } from '../../types/protocol.ts'
import type { OrgCore } from './core.ts'

export function createTask(host: OrgCore, actor: string, request: Extract<Request, { op: 'task.create' }>) {
  return host.mutate(actor, request, () => host.requireDispatch(actor), () => {
      requireThat(host.teamsBlueprint!.taskKinds[request.kind], 'INVALID_REQUEST', 'Unknown task kind.')
      const id = randomUUID()
      const draft = host.parse(TaskSchema, {
        id, feature: request.feature, kind: request.kind, deps: request.deps,
        body: request.body, state: 'pending', assignee: null, waitingOn: request.deps, createdAt: Date.now()})
      host.deps(draft, request.deps)
      host.database.run('INSERT INTO tasks(id,feature,kind,deps_json,body,state,created_at) VALUES(?,?,?,?,?,?,?)', id, request.feature,
        request.kind, JSON.stringify(request.deps), request.body, host.depsDone(draft) ? 'ready' : 'pending', Date.now())
      return { accepted: true, op: 'task.create', id, task: host.task(id) }}
  ) as { accepted: true; op: 'task.create'; id: string; task: Task }}

export function taskDeps(host: OrgCore, actor: string, request: Extract<Request, { op: 'task.deps' }>) {
  return host.mutate(actor, request, () => host.requireDispatch(actor), () => {
      const task = host.task(request.task)
      requireThat(task.state === 'pending' || task.state === 'ready', 'CONFLICT', 'Task dependencies are frozen after dispatch.')
      host.deps(task, request.deps)
      host.database.run('UPDATE tasks SET deps_json=?,state=? WHERE id=?', JSON.stringify(request.deps), dependenciesDone(
          request.deps, (dep) => (host.database.get('SELECT state FROM tasks WHERE id=?', dep) as
                | { state?: TaskState } | undefined)?.state) ? 'ready' : 'pending', task.id)
      return {
        accepted: true, op: 'task.deps', id: task.id, task: host.task(task.id)
      }}) as { accepted: true; op: 'task.deps'; id: string; task: Task }}

export function featurePlan(host: OrgCore, actor: string, request: Extract<Request, { op: 'feature.plan' }>) {
  return host.mutate(actor, request, () => host.requireDispatch(actor), () => {
      const refs = new Map<string, string>()
      for (const entry of request.tasks) {
        requireThat(!refs.has(entry.ref) && !host.database.get('SELECT id FROM tasks WHERE id=?', entry.ref), 'INVALID_REQUEST',
          'Plan refs must be unique and must not reuse task IDs.')
        requireThat(host.teamsBlueprint!.taskKinds[entry.kind], 'INVALID_REQUEST', 'Unknown task kind.')
        requireThat(new Set(entry.deps).size === entry.deps.length, 'INVALID_REQUEST', 'Duplicate task dependency.')
        refs.set(entry.ref, randomUUID())}
      const drafts = request.tasks.map((entry) => ({
        id: refs.get(entry.ref)!, entry, deps: entry.deps.map((dep) => {
          requireThat(dep !== entry.ref, 'INVALID_REQUEST', 'A task cannot depend on itself.')
          const local = refs.get(dep)
          if (local) return local
          requireThat(host.database.get('SELECT id FROM tasks WHERE id=?', dep), 'INVALID_REQUEST', 'Unknown task dependency.')
          return dep})}))
      const now = Date.now()
      for (const item of drafts)
        host.database.run('INSERT INTO tasks(id,feature,kind,deps_json,body,state,created_at) VALUES(?,?,?,?,?,?,?)',
          item.id, request.feature, item.entry.kind, JSON.stringify(item.deps), item.entry.body, 'pending', now)
      for (const item of drafts) host.deps(host.task(item.id), item.deps)
      for (const item of drafts) {
        const task = host.task(item.id)
        host.database.run('UPDATE tasks SET state=? WHERE id=?', host.depsDone(task) ? 'ready' : 'pending', task.id)}
      return {
        accepted: true, op: 'feature.plan', id: request.feature, tasks: drafts.map((item) => host.task(item.id))
      }}) as { accepted: true; op: 'feature.plan'; id: string; tasks: Task[] }}