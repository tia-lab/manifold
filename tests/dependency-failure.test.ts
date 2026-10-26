import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OrgMutationEnvelopeSchema, OrgStatusSchema, ReadyTaskPageSchema, TaskPageSchema } from '../src/types/protocol.ts';
import { fixture } from './helpers.ts';

function teamsBlueprint(): any {
  return {
    version: 1,
    templates: {
      pipeline: {
        memberSlots: [{ role: 'lead', count: 1 }, { role: 'worker', count: 1 }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 2, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'owner' },
      },
    },
    taskKinds: { implement: { template: 'pipeline' } },
    caps: { maxTeams: 4, maxMembersPerTeam: 2, maxActiveAssignments: 4, maxClaimsPerAssignment: 4, meshMaxRounds: 2 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true, mayCreateTeam: ['pipeline'], mayScaleTeam: true, mayRetireTeam: true, mayProposeTemplate: true },
      worker: { mayAssign: false, mayDispatch: false, mayCreateTeam: [], mayScaleTeam: false, mayRetireTeam: false, mayProposeTemplate: false },
    },
  };
}
function orgFixture(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  f.manifest.teams = true; f.save();
  writeFileSync(join(f.root, '.pi/manifold/teams.json'), JSON.stringify(teamsBlueprint()));
  return f;
}

test('a failed dependency is visibly blocked and task.deps resolves it', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const create = (requestId: string, feature: string, deps: string[] = []) =>
    OrgMutationEnvelopeSchema.parse(store.execute(owner, {
      op: 'task.create', requestId, feature, kind: 'implement', deps, body: 'work'
    })).result.task!;
  const failed = create('create-failed', 'blocked');
  const dependent = create('create-dependent', 'blocked', [failed.id]);
  const cancelled = create('create-cancelled', 'blocked');
  const cancelledDependent = create('create-cancelled-dependent', 'blocked', [cancelled.id]);
  assert.equal(failed.state, 'ready');
  assert.equal(dependent.state, 'pending');
  store.database.run("UPDATE tasks SET state='failed' WHERE id=?", failed.id);
  store.database.run("UPDATE tasks SET state='cancelled' WHERE id=?", cancelled.id);
  const before = store.database.get('SELECT state,deps_json FROM tasks WHERE id=?', dependent.id);
  const page = TaskPageSchema.parse(store.execute(owner, { op: 'org.tasks', limit: 50 }));
  const view = page.items.find(item => item.id === dependent.id)!;
  assert.equal(view.state, 'pending');
  assert.deepEqual(view.blockedBy, [{ task: failed.id, state: 'failed' }]);
  assert.deepEqual(page.items.find(item => item.id === failed.id)!.blockedBy, []);
  assert.deepEqual(page.items.find(item => item.id === cancelledDependent.id)!.blockedBy,
    [{ task: cancelled.id, state: 'cancelled' }]);
  const ready = ReadyTaskPageSchema.parse(store.execute(owner, { op: 'org.ready', limit: 50 }));
  assert.equal(ready.items.some(item => item.id === dependent.id), false,
    'org.ready surfaces only dispatchable ready tasks; blocked pending work stays in org.tasks');
  const statusBefore = OrgStatusSchema.parse(store.execute(owner, { op: 'org.status' }));
  assert.equal(statusBefore.readyTasks, ready.items.length, 'status.readyTasks agrees with org.ready');
  assert.deepEqual(store.database.get('SELECT state,deps_json FROM tasks WHERE id=?', dependent.id), before,
    'reads must not mutate the dependent task');
  const resolved = OrgMutationEnvelopeSchema.parse(store.execute(owner,
    { op: 'task.deps', requestId: 'resolve-dependent', task: dependent.id, deps: [] })).result.task!;
  assert.equal(resolved.state, 'ready');
  assert.deepEqual(resolved.blockedBy, []);
  const replay = OrgMutationEnvelopeSchema.parse(store.execute(owner,
    { op: 'task.deps', requestId: 'resolve-dependent', task: dependent.id, deps: [] })).result.task!;
  assert.equal(replay.state, 'ready');
  assert.deepEqual(replay.blockedBy, []);
  const readyAfter = ReadyTaskPageSchema.parse(store.execute(owner, { op: 'org.ready', limit: 50 }));
  const resolvedView = readyAfter.items.find(item => item.id === dependent.id)!;
  assert.equal(resolvedView.state, 'ready');
  assert.deepEqual(resolvedView.blockedBy, []);
  assert.equal(resolvedView.template, 'pipeline');
  const statusAfter = OrgStatusSchema.parse(store.execute(owner, { op: 'org.status' }));
  assert.equal(statusAfter.readyTasks, readyAfter.items.length, 'status.readyTasks agrees with org.ready after resolution');
});

test('wide dependency pages use a bounded number of queries', t => {
  const seed = (kind: 'pending' | 'ready', dependencyState: string) => {
    const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
    const dependencyIds = Array.from({ length: 64 }, (_, index) => `z-${kind}-${String(index).padStart(3, '0')}`);
    const taskIds = Array.from({ length: 50 }, (_, index) => `a-${kind}-${String(index).padStart(3, '0')}`);
    for (const id of dependencyIds)
      store.database.run('INSERT INTO tasks(id,feature,kind,deps_json,body,state,created_at) VALUES(?,?,?,?,?,?,?)',
        id, 'wide', 'implement', '[]', 'dependency', dependencyState, Date.now());
    for (const id of taskIds)
      store.database.run('INSERT INTO tasks(id,feature,kind,deps_json,body,state,created_at) VALUES(?,?,?,?,?,?,?)',
        id, 'wide', 'implement', JSON.stringify(dependencyIds), 'target', kind, Date.now());
    return { store, owner };
  };
  const countQueries = (store: ReturnType<ReturnType<typeof orgFixture>['open']>, work: () => void) => {
    const database = store.database as any;
    const originalAll = database.all.bind(database), originalGet = database.get.bind(database), originalRun = database.run.bind(database);
    let queries = 0;
    database.all = (...args: any[]) => { queries++; return originalAll(...args); };
    database.get = (...args: any[]) => { queries++; return originalGet(...args); };
    database.run = (...args: any[]) => { queries++; return originalRun(...args); };
    try { work(); } finally {
      database.all = originalAll; database.get = originalGet; database.run = originalRun;
    }
    return queries;
  };

  const pending = seed('pending', 'failed');
  let pendingPage: unknown;
  const pendingQueries = countQueries(pending.store, () => {
    pendingPage = pending.store.execute(pending.owner, { op: 'org.tasks', limit: 50 });
  });
  const tasks = TaskPageSchema.parse(pendingPage);
  assert.equal(tasks.items.length, 50);
  assert.ok(tasks.items.every(task => task.blockedBy.length === 64));
  assert.ok(pendingQueries <= 4, 'wide blocked task page used ' + pendingQueries + ' queries');

  const ready = seed('ready', 'done');
  let readyPage: unknown;
  const readyQueries = countQueries(ready.store, () => {
    readyPage = ready.store.execute(ready.owner, { op: 'org.ready', limit: 50 });
  });
  const readyTasks = ReadyTaskPageSchema.parse(readyPage);
  assert.equal(readyTasks.items.length, 50);
  assert.ok(readyTasks.items.every(task => task.blockedBy.length === 0 && task.template === 'pipeline'));
  assert.ok(readyQueries <= 4, 'wide ready task page used ' + readyQueries + ' queries');
});

test('the all-success dependency path still promotes normally', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const create = (requestId: string, feature: string, deps: string[] = []) =>
    OrgMutationEnvelopeSchema.parse(store.execute(owner, {
      op: 'task.create', requestId, feature, kind: 'implement', deps, body: 'work'
    })).result.task!;
  const done = create('create-done', 'success');
  const dependent = create('create-next', 'success', [done.id]);
  assert.equal(dependent.state, 'pending');
  store.database.run("UPDATE tasks SET state='done' WHERE id=?", done.id);
  store.org.promoteReadyTasks();
  const page = TaskPageSchema.parse(store.execute(owner, { op: 'org.tasks', limit: 50 }));
  const view = page.items.find(item => item.id === dependent.id)!;
  assert.equal(view.state, 'ready');
  assert.deepEqual(view.blockedBy, []);
  const ready = ReadyTaskPageSchema.parse(store.execute(owner, { op: 'org.ready', limit: 50 }));
  assert.ok(ready.items.some(item => item.id === dependent.id && item.state === 'ready'));
});
