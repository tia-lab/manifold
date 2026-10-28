import test from 'node:test';
import assert from 'node:assert/strict';
import { OrgMutationEnvelopeSchema } from '../src/types/protocol.ts';
import { fixture } from './helpers.ts';
import type { CloseTarget, Launcher, LaunchInput, PaneProvider, SessionTerminator } from '../src/types/org.ts';

function teams(root: string): any {
  return {
    version: 1,
    templates: {
      pipeline: {
        memberSlots: [{ role: 'lead', count: 1, profile: 'provisioned' },
          { role: 'worker', count: 1, profile: 'provisioned' }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 2, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'idle' },
      },
      'hub-pm': {
        memberSlots: [{ role: 'pm', count: 1, profile: 'provisioned' },
          { role: 'worker', count: 1, profile: 'provisioned' }],
        topology: { mode: 'hub', convergerRole: 'pm' },
        bounds: { minMembers: 2, maxMembers: 2, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'idle' },
      },
      owned: {
        memberSlots: [{ role: 'lead', count: 1, profile: 'provisioned' },
          { role: 'worker', count: 1, profile: 'provisioned' }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 2, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'owner' },
      },
    },
    taskKinds: { implement: { template: 'pipeline' } },
    caps: { maxTeams: 8, maxMembersPerTeam: 2, maxActiveAssignments: 8, maxTeamsPerOwner: 4,
      maxClaimsPerAssignment: 2, meshMaxRounds: 2 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true,
        compose: { templates: ['pipeline', 'hub-pm', 'owned'], topologies: ['hub', 'mesh', 'sequential'] },
        scale: { templates: ['pipeline', 'hub-pm', 'owned'], scope: 'all' }, retireOwn: 'all' },
      lead: { mayAssign: true, mayDispatch: true, retireOwn: 'none' },
      worker: { mayAssign: false, mayDispatch: false, retireOwn: 'none' },
      pm: { mayAssign: true, mayDispatch: true, compose: { templates: ['hub-pm'], topologies: ['hub', 'mesh'] },
        scale: { templates: ['hub-pm'], scope: 'own' }, retireOwn: 'own' },
    },
    launchProfiles: { provisioned: { kind: 'pi', executable: 'pi', model: 'openai-codex/gpt-6.1-sol',
      cwd: root, arguments: [], timeoutMs: 30000 } },
  };
}
class FakePanes implements PaneProvider {
  calls = 0;
  provide(): { pane: string; tab: string } { this.calls += 1; return { pane: 'w9:p' + (90 + this.calls), tab: 'w9:t' + (90 + this.calls) }; }
  renameTab() { /* not exercised */ }
}
class FakeLaunch implements Launcher {
  launch(input: LaunchInput) { return { name: input.name, pane: input.pane ?? input.profile.pane ?? '', status: 'idle' }; }
}
class FakeTerminator implements SessionTerminator { close(_target: CloseTarget) { /* not exercised */ } }
function orgFixture(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  f.manifest.roles.lead = { sendTo: [] };
  f.manifest.roles.pm = { sendTo: [] };
  f.manifest.agents = f.manifest.agents.filter(agent => agent.id !== 'worker' && agent.id !== 'human');
  f.manifest.agents.push(
    { id: 'lead1', role: 'lead', team: 'main' },
    { id: 'worker1', role: 'worker', team: 'main' },
    { id: 'worker2', role: 'worker', team: 'main' },
    { id: 'pm1', role: 'pm', team: 'main' },
  );
  f.manifest.humanFacingRole = 'owner';
  f.setTeams(teams(f.root));
  return f;
}
const compose = (requestId: string, extra: Record<string, unknown> = {}) => ({ op: 'team.compose' as const,
  requestId, template: 'pipeline', size: 2, reason: 'contract probe', launch: false, ...extra });

test('the composer may fill its own converger slot while it is live', t => {
  const f = orgFixture(t), panes = new FakePanes();
  const store = f.open(new FakeLaunch(), panes, new FakeTerminator());
  const pm = store.bind('pm1', 'pm-session');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(pm,
    compose('self-converger', { template: 'hub-pm', launch: true }))).result.team!;
  assert.deepEqual(team.members.map(member => member.agent).sort(), ['pm1', 'worker1']);
  assert.equal(team.members.find(member => member.role === 'pm')!.agent, 'pm1');
  store.close();
});

test('a topology override needs declared compose.topologies and a valid topology', t => {
  const f = orgFixture(t), store = f.open(), pm = store.bind('pm1', 'pm-session');
  // pm has topologies ['hub']; overriding the converger inside hub is allowed by permission,
  // but an override on a template the role may not shape is refused.
  const owner = store.bind('lead1', 'lead-session');
  assert.throws(() => store.execute(owner, compose('no-topology-permission',
    { topology: { mode: 'hub', convergerRole: 'lead' } })), { code: 'DENIED' });
  assert.throws(() => store.execute(pm, compose('bad-converger',
    { template: 'hub-pm', topology: { mode: 'hub', convergerRole: 'ghost' } })), { code: 'INVALID_REQUEST' });
  assert.throws(() => store.execute(pm, compose('rounds-over-cap',
    { template: 'hub-pm', topology: { mode: 'mesh', convergerRole: 'pm', rounds: 3 } })), { code: 'INVALID_REQUEST' });
  assert.throws(() => store.execute(pm, compose('mode-not-allowed',
    { template: 'hub-pm', topology: { mode: 'relay' } })), { code: 'DENIED' });
  store.close();
});

test('a delegate may not compose an owner-retire template it could never dismantle', t => {
  const f = orgFixture(t), store = f.open(), pm = store.bind('pm1', 'pm-session');
  assert.throws(() => store.execute(pm, compose('owner-mode', { template: 'owned' })), { code: 'DENIED' });
  store.close();
});
