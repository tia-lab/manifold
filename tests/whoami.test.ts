import test from 'node:test';
import assert from 'node:assert/strict';
import { OrgMutationEnvelopeSchema } from '../src/types/protocol.ts';
import { fixture } from './helpers.ts';
import { seatAgents } from '../src/storage/seats.ts';
import type { Launcher, LaunchInput, PaneProvider, SessionTerminator } from '../src/types/org.ts';

class Panes implements PaneProvider {
  calls = 0;
  provide() { this.calls += 1; return { pane: 'w9:p' + (90 + this.calls), tab: 'w9:t' + (90 + this.calls) }; }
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
    caps: { maxTeams: 4, maxMembersPerTeam: 2, maxActiveAssignments: 4, maxTeamsPerOwner: 2,
      maxClaimsPerAssignment: 2, meshMaxRounds: 1 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true, compose: { templates: ['pipeline'] },
        scale: { templates: ['pipeline'], scope: 'all' }, retireOwn: 'all' },
      lead: { mayAssign: true, mayDispatch: false, compose: { templates: ['pipeline'] },
        scale: { templates: ['pipeline'], scope: 'own' }, retireOwn: 'own' },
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
const whoami = (store: any, binding: any) => store.execute(binding, { op: 'whoami' });
const compose = (requestId: string) => ({
  op: 'team.compose' as const, requestId, template: 'pipeline', size: 2, reason: 'whoami', launch: false });

test('whoami reports the bound identity, role and effective permissions', t => {
  const f = orgFixture(t), store = f.open(new Launch(), new Panes(), new Terminator());
  const owner = store.bind('human', 'owner'), lead = store.bind('lead1', 'lead');
  const mine = whoami(store, lead), boss = whoami(store, owner);
  assert.equal(mine.agent, 'lead1');
  assert.equal(mine.role, 'lead');
  assert.equal(mine.humanFacing, false);
  assert.deepEqual(mine.permissions.composeTemplates, ['pipeline']);
  assert.equal(mine.permissions.scaleScope, 'own');
  assert.equal(mine.permissions.mayDispatch, false);
  assert.equal(boss.humanFacing, true);
  assert.equal(boss.permissions.scaleScope, 'all');
  store.close();
});

test('capacity: the human-facing role has no per-owner quota and keeps the reserve', t => {
  const f = orgFixture(t), store = f.open(new Launch(), new Panes(), new Terminator());
  const owner = store.bind('human', 'owner'), lead = store.bind('lead1', 'lead');
  OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('owned')));
  const mine = whoami(store, lead), boss = whoami(store, owner);
  assert.equal(mine.capacity.owned.max, 2);
  assert.equal(boss.capacity.owned, null);
  assert.equal(boss.capacity.seats.reserved, 1);
  assert.equal(mine.capacity.seats.reserved, 0);
  assert.equal(boss.capacity.seats.committed, seatAgents(store.database).size);
  assert.equal(boss.capacity.teams.max, 4);
  store.close();
});

test('whoami lists only the actor teams and assignments, with nextAction', t => {
  const f = orgFixture(t), store = f.open(new Launch(), new Panes(), new Terminator());
  const owner = store.bind('human', 'owner'), lead = store.bind('lead1', 'lead'), worker = store.bind('worker1', 'worker');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('mine'))).result.team!;
  const task = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'task.create', requestId: 'task', feature: 'f', kind: 'implement', body: 'work' })).result.task!;
  OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'assign', requestId: 'assign', task: task.id, team: team.id, assignee: 'lead1', goal: 'g', acceptance: 'e' }));
  const mine = whoami(store, lead), other = whoami(store, worker), boss = whoami(store, owner);
  assert.deepEqual(mine.teams.map((entry: any) => entry.id), [team.id]);
  assert.equal(mine.teams[0].role, 'lead');
  assert.equal(mine.assignments.length, 1);
  assert.equal(mine.assignments[0].nextAction, 'report');
  assert.equal(other.assignments.length, 0);
  // The lead sees the whole project in org.assignments; whoami stays personal.
  assert.equal(boss.assignments.length, 1);
  store.close();
});

test('whoami is a read: no history row and no team mutation', t => {
  const f = orgFixture(t), store = f.open(new Launch(), new Panes(), new Terminator());
  const owner = store.bind('human', 'owner');
  OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('read-only')));
  const before = Number(store.database.get('SELECT COUNT(*) AS n FROM teams_history')!.n);
  whoami(store, owner);
  whoami(store, owner);
  assert.equal(Number(store.database.get('SELECT COUNT(*) AS n FROM teams_history')!.n), before);
  store.close();
});

test('unreconciled launches are surfaced in capacity', t => {
  const f = orgFixture(t), store = f.open(new Launch(), new Panes(), new Terminator());
  const owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('stale-seat'))).result.team!;
  const now = Date.now(), intent = 'intent-stale';
  store.database.run('INSERT INTO creation_intents(id,team,template,members_json,proposed_by,state) VALUES(?,?,?,?,?,?)',
    intent, team.id, 'pipeline', '[]', 'human', 'reconciled');
  store.database.run('INSERT INTO launches(id,intent,team,agent,purpose,profile,name,pane,state,requested_at,updated_at)' +
    ' VALUES(?,?,?,?,?,?,?,?,?,?,?)', 'launch-stale', intent, team.id, 'worker2', 'scale', 'p', 'worker2', 'w9:p-stale',
    'launched', now - 19 * 60 * 60 * 1000, now - 19 * 60 * 60 * 1000);
  assert.deepEqual(whoami(store, owner).capacity.unreconciled, ['worker2']);
  store.close();
});
