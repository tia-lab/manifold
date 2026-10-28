import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/storage/store.ts';
import { fixture } from './helpers.ts';
import type { Launcher, LaunchInput, PaneProvider, SessionTerminator } from '../src/types/org.ts';

class Panes implements PaneProvider {
  calls = 0;
  provide() { this.calls += 1; return { pane: 'w9:p' + (96 + this.calls), tab: 'w9:t' + (96 + this.calls) }; }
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
      lead: { mayAssign: true, mayDispatch: true, compose: { templates: ['pipeline'] },
        scale: { templates: ['pipeline'], scope: 'own' }, retireOwn: 'own' },
      worker: { mayAssign: false, mayDispatch: false },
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
    { id: 'worker1', role: 'worker', team: 'main' });
  f.setTeams(teams(f.root));
  return f;
}
const compose = (requestId: string) => ({
  op: 'team.compose' as const, requestId, template: 'pipeline', size: 2, reason: 'refusal probe', launch: false });

test('compose, assign and dispatch denials name the role and the governing field', t => {
  const f = orgFixture(t);
  const store = f.open(new Launch(), new Panes(), new Terminator()), owner = store.bind('human', 'owner');
  const worker = store.bind('worker1', 'worker');
  assert.throws(() => store.execute(worker, compose('worker-compose')),
    { code: 'DENIED', message: /role 'worker' may not compose template 'pipeline'.*teams\.permissions\.worker\.compose\.templates = \[\]/ });
  assert.throws(() => store.execute(worker, { op: 'assign', requestId: 'worker-assign', task: 't', team: 'x',
    assignee: 'lead1', goal: 'g', acceptance: 'e' }),
  { code: 'DENIED', message: /role 'worker' may not assign work; teams\.permissions\.worker\.mayAssign is false/ });
  assert.throws(() => store.execute(worker, { op: 'dispatch', requestId: 'worker-dispatch', task: 't',
    goal: 'g', acceptance: 'e' }),
  { code: 'DENIED', message: /role 'worker' may not dispatch tasks; teams\.permissions\.worker\.mayDispatch is false/ });
  // The execute envelope is a union by operation; this probe only needs the mutation result.
  assert.ok((store.execute(owner, compose('owner-compose')) as { result?: unknown }).result);
  store.close();
});

test('scale and retire denials name the scope and the creator', t => {
  const f = orgFixture(t);
  const store = f.open(new Launch(), new Panes(), new Terminator()), owner = store.bind('human', 'owner');
  const lead = store.bind('lead1', 'lead');
  const team = store.execute(owner, compose('owned')) as any;
  assert.throws(() => store.execute(lead, { op: 'team.scale', requestId: 'lead-scale', team: team.result.team.id,
    add: { agent: 'worker2', role: 'worker' }, reason: 'not mine' }),
  { code: 'DENIED', message: /may only scale its own teams .*scale\.scope = 'own'.*created by human/ });
  assert.throws(() => store.execute(lead, { op: 'team.drain', requestId: 'lead-drain', team: team.result.team.id }),
    { code: 'DENIED', message: /may only retire its own teams .*retireOwn = 'own'.*created by human/ });
  store.close();
});

test('an already-created team explains the only launch paths and the recovery sequence', t => {
  const f = orgFixture(t);
  const store = f.open(new Launch(), new Panes(), new Terminator()), owner = store.bind('human', 'owner');
  const team = store.execute(owner, compose('created')) as any;
  const intent = String(store.database.get('SELECT id FROM creation_intents WHERE team=?', team.result.team.id)!.id);
  assert.throws(() => store.execute(owner, { op: 'team.launch', requestId: 'late-launch', intent }),
    { code: 'CONFLICT', message: /already created.*team\.compose with launch:true.*drain -> retire -> archive/ });
  store.close();
});

test('a stale digest tells the operator to rebind before activating', t => {
  const f = fixture(t);
  f.open().close();
  f.manifest.agents.push({ id: 'added', role: 'worker', team: 'main' });
  f.save();
  assert.throws(() => new Store(f.root),
    { code: 'STALE_POLICY', message: /\/manifold rebind/ });
});
