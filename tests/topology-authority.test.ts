import test from 'node:test';
import assert from 'node:assert/strict';
import { OrgMutationEnvelopeSchema } from '../src/types/protocol.ts';
import { fixture, pendingMembers } from './helpers.ts';
import type { Launcher, LaunchInput, PaneProvider, SessionTerminator } from '../src/types/org.ts';

class Panes implements PaneProvider {
  calls = 0;
  provide() { this.calls += 1; return { pane: 'w9:p' + (60 + this.calls), tab: 'w9:t' + (60 + this.calls) }; }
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
      hub: {
        memberSlots: [{ role: 'lead', count: 1, profile: 'p' }, { role: 'worker', count: 2, profile: 'p' }],
        topology: { mode: 'hub', convergerRole: 'lead' },
        bounds: { minMembers: 2, maxMembers: 3, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'idle' },
      },
      seq: {
        memberSlots: [{ role: 'lead', count: 1, profile: 'p' }, { role: 'worker', count: 1, profile: 'p' }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 2, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['other'], retirePolicy: { mode: 'idle' },
      },
      mixed: {
        memberSlots: [{ role: 'lead', count: 1, profile: 'p' }, { role: 'worker', count: 2, profile: 'p' }],
        topology: { mode: 'sequential', phases: { reported: { mode: 'hub', convergerRole: 'lead' } } },
        bounds: { minMembers: 2, maxMembers: 3, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['mixed'], retirePolicy: { mode: 'idle' },
      },
    },
    taskKinds: { implement: { template: 'hub' }, other: { template: 'seq' }, mixed: { template: 'mixed' } },
    caps: { maxTeams: 4, maxMembersPerTeam: 3, maxActiveAssignments: 4, maxTeamsPerOwner: 4,
      maxClaimsPerAssignment: 2, meshMaxRounds: 2 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true, compose: { templates: ['hub', 'seq', 'mixed'], topologies: ['hub', 'sequential'] },
        scale: { templates: ['hub', 'seq', 'mixed'], scope: 'all' }, retireOwn: 'all' },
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

test('the last converger cannot be scaled out of a hub team', t => {
  const f = orgFixture(t);
  const store = f.open(new Launch(), new Panes(), new Terminator()), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.compose', requestId: 'hub-create', template: 'hub', size: 3, reason: 'hub probe', launch: false,
  })).result.team!;
  assert.throws(() => store.execute(owner, { op: 'team.scale', requestId: 'drop-converger',
    team: team.id, remove: 'lead1', reason: 'drop the converger' }),
  { code: 'CONFLICT', message: /last lead member/ });
  store.close();
});

test('a phase-level converger is protected from removal too', t => {
  const f = orgFixture(t);
  const store = f.open(new Launch(), new Panes(), new Terminator()), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.compose', requestId: 'phase-hub', template: 'mixed', size: 3, reason: 'phase', launch: false })).result.team!;
  assert.throws(() => store.execute(owner, { op: 'team.scale', requestId: 'drop-phase-converger',
    team: team.id, remove: 'lead1', reason: 'drop phase converger' }),
  { code: 'CONFLICT', message: /last lead member/ });
  store.close();
});

test('a stored topology override governs finalize, not the template default', t => {
  const f = orgFixture(t);
  const store = f.open(new Launch(), new Panes(), new Terminator()), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.compose', requestId: 'seq-override', template: 'seq', size: 2, reason: 'override probe',
    launch: false, topology: { mode: 'hub', convergerRole: 'lead' },
  })).result.team!;
  assert.equal(team.topology.mode, 'hub');
  const task = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'task.create', requestId: 'hub-task', feature: 'f1', kind: 'other', body: 'work',
  })).result.task!;
  const assignee = String(team.members.find(member => member.role === 'lead')!.agent);
  const lead = store.bind(assignee, 'lead-binding');
  pendingMembers(store, team.id);
  assert.throws(() => store.execute(owner, {
    op: 'assign', requestId: 'owner-a1', task: task.id, team: team.id, assignee, goal: 'probe', acceptance: 'evidence',
  }), { code: 'DENIED', message: /converger role lead/ });
  const assignment = OrgMutationEnvelopeSchema.parse(store.execute(lead, {
    op: 'assign', requestId: 'a1', task: task.id, team: team.id, assignee, goal: 'probe', acceptance: 'evidence',
  })).result.assignment!;
  store.execute(lead, { op: 'report', requestId: 'r1', assignment: assignment.id, evidence: 'done' });
  const finalized = OrgMutationEnvelopeSchema.parse(store.execute(lead, {
    op: 'finalize', requestId: 'f1', assignment: assignment.id, decision: 'accept',
  })).result.assignment!;
  assert.equal(finalized.state, 'finalized');
  store.close();
});

test('a nested phase topology is refused instead of stored inert', t => {
  const f = orgFixture(t);
  const store = f.open(new Launch(), new Panes(), new Terminator()), owner = store.bind('human', 'owner');
  assert.throws(() => store.execute(owner, {
    op: 'team.compose', requestId: 'nested', template: 'seq', size: 2, reason: 'nested phases', launch: false,
    topology: { mode: 'sequential', phases: { reported: { mode: 'hub', convergerRole: 'lead',
      phases: { finalized: { mode: 'hub', convergerRole: 'lead' } } } } },
  }), { code: 'INVALID_REQUEST', message: /nested phases/ });
  store.close();
});
