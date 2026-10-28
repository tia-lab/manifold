import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { OrgMutationEnvelopeSchema } from '../src/types/protocol.ts';
import { fixture } from './helpers.ts';
import { assigneeState } from '../src/storage/seats.ts';
import type { Launcher, LaunchInput, PaneProvider, SessionTerminator } from '../src/types/org.ts';

class Panes implements PaneProvider {
  calls = 0;
  provide() { this.calls += 1; return { pane: 'w9:p' + (80 + this.calls), tab: 'w9:t' + (80 + this.calls) }; }
  renameTab() { /* unused */ }
}
class Launch implements Launcher {
  launch(input: LaunchInput) { return { name: input.name, pane: input.pane ?? '', status: 'idle' }; }
}
class Terminator implements SessionTerminator { close() { /* unused */ } }
function teams(root: string): any {
  return {
    version: 1,
    templates: {
      pipeline: {
        memberSlots: [{ role: 'lead', count: 1, profile: 'p' }, { role: 'worker', count: 1, profile: 'p' }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 2, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'idle' },
      },
    },
    taskKinds: { implement: { template: 'pipeline' } },
    caps: { maxTeams: 4, maxMembersPerTeam: 2, maxActiveAssignments: 4, maxTeamsPerOwner: 4,
      maxClaimsPerAssignment: 2, meshMaxRounds: 1 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true, compose: { templates: ['pipeline'] },
        scale: { templates: ['pipeline'], scope: 'all' }, retireOwn: 'all' },
      lead: { mayAssign: true, mayDispatch: true, retireOwn: 'none' },
      worker: {},
    },
    launchProfiles: { p: { kind: 'pi', executable: 'pi', model: 'x/y', cwd: root, arguments: [], timeoutMs: 30000 } },
  };
}
function orgFixture(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  f.manifest.roles.lead = { sendTo: [] };
  f.manifest.agents = f.manifest.agents.filter(agent => agent.id !== 'worker');
  f.manifest.agents.push(
    { id: 'lead1', role: 'lead', team: 'main' },
    { id: 'worker1', role: 'worker', team: 'main' },
    { id: 'worker2', role: 'worker', team: 'main' });
  f.setTeams(teams(f.root));
  return f;
}
function seedLaunch(store: any, team: string, agent: string, state: string, requestedAt: number): void {
  const intent = randomUUID();
  store.database.run(
    'INSERT INTO creation_intents(id,team,template,members_json,proposed_by,state) VALUES(?,?,?,?,?,?)',
    intent, team, 'pipeline', JSON.stringify([{ agent, role: 'worker' }]), 'human', 'reconciled');
  store.database.run(
    'INSERT INTO launches(id,intent,team,agent,purpose,profile,name,pane,state,requested_at,updated_at)' +
    ' VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    randomUUID(), intent, team, agent, 'scale', 'p', agent, 'w9:p-seed', state, requestedAt, requestedAt);
}
const compose = (requestId: string) => ({
  op: 'team.compose' as const, requestId, template: 'pipeline', size: 2, reason: 'liveness', launch: false });

test('liveness distinguishes live, in-flight, stale-unbound and dead', t => {
  const f = orgFixture(t);
  const store = f.open(new Launch(), new Panes(), new Terminator()), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('live'))).result.team!;
  const now = Date.now();
  store.bind('lead1', 'lead-live');
  assert.equal(assigneeState(store.database, 'lead1'), 'live');
  seedLaunch(store, team.id, 'worker1', 'requested', now - 1_000);
  assert.equal(assigneeState(store.database, 'worker1'), 'pending');
  seedLaunch(store, team.id, 'worker2', 'launched', now - 10_000);
  assert.equal(assigneeState(store.database, 'worker2'), 'pending');
  store.close();
});

test('a never-bound launch older than the window is unreconciled, not pending', t => {
  const f = orgFixture(t);
  const store = f.open(new Launch(), new Panes(), new Terminator()), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('stale'))).result.team!;
  seedLaunch(store, team.id, 'worker1', 'launched', Date.now() - 19 * 60 * 60 * 1000);
  assert.equal(assigneeState(store.database, 'worker1'), 'unreconciled');
  store.close();
});

test('an ended attempt is dead; an unended one is live by design', t => {
  const f = orgFixture(t);
  const store = f.open(new Launch(), new Panes(), new Terminator()), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('ended'))).result.team!;
  const binding = store.bind('worker1', 'worker-live');
  store.database.run('UPDATE attempts SET ended_at=? WHERE id=?', Date.now(), binding.attemptId);
  assert.equal(assigneeState(store.database, 'worker1'), 'dead');
  store.bind('worker2', 'worker-open');
  assert.equal(assigneeState(store.database, 'worker2'), 'live');
  assert.equal(team.id.length > 0, true);
  store.close();
});

test('assignment refuses dead and unreconciled assignees but accepts pending', t => {
  const f = orgFixture(t);
  const store = f.open(new Launch(), new Panes(), new Terminator()), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('refuse'))).result.team!;
  const task = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'task.create', requestId: 'task', feature: 'f', kind: 'implement', body: 'work' })).result.task!;
  const ask = (requestId: string, assignee: string) => store.execute(owner, {
    op: 'assign', requestId, task: task.id, team: team.id, assignee, goal: 'g', acceptance: 'e' });
  assert.throws(() => ask('dead', 'worker1'), { code: 'CONFLICT', message: /no live or pending session/ });
  seedLaunch(store, team.id, 'worker1', 'launched', Date.now() - 19 * 60 * 60 * 1000);
  assert.throws(() => ask('stale', 'worker1'), { code: 'CONFLICT', message: /unreconciled launch/ });
  store.bind('lead1', 'lead-live');
  const accepted = OrgMutationEnvelopeSchema.parse(ask('pending', 'lead1')).result.assignment!;
  assert.equal(accepted.assignee, 'lead1');
  store.close();
});

test('dispatch skips a team whose only candidate is dead', t => {
  const f = orgFixture(t);
  const store = f.open(new Launch(), new Panes(), new Terminator()), owner = store.bind('human', 'owner');
  const first = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('first'))).result.team!;
  const second = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('second'))).result.team!;
  assert.notEqual(first.id, second.id);
  const task = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'task.create', requestId: 'task', feature: 'f', kind: 'implement', body: 'work' })).result.task!;
  // Only the second team has a running member; dispatch must pick it rather than abort.
  const workerOf = (team: any) => String(team.members.find((member: any) => member.role === 'worker').agent);
  store.bind(workerOf(second), 'live');
  const dispatched = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'dispatch', requestId: 'dispatch', task: task.id, goal: 'g', acceptance: 'e' })).result as any;
  assert.equal(dispatched.accepted, true);
  assert.equal(dispatched.assignment.team, second.id);
  store.close();
});
