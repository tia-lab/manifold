import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.ts';
import type { CloseTarget, Launcher, LaunchInput, PaneProvider, SessionTerminator } from '../src/types/org.ts';

class FakePanes implements PaneProvider {
  provide() { return { pane: 'w1:p1', tab: 'w1:t1' }; }
  renameTab() { /* not exercised */ }
}
class FakeLaunch implements Launcher {
  launch(input: LaunchInput) { return { name: input.name, pane: input.pane ?? input.profile.pane ?? '', status: 'idle' }; }
}
class FakeTerminator implements SessionTerminator { close(_target: CloseTarget) { /* not exercised */ } }

test('team.scale launch defaults a missing profile from the template slot', t => {
  const f = fixture(t);
  f.manifest.roles = { owner: { sendTo: [] }, lead: { sendTo: [] }, engineer: { sendTo: [] } };
  f.manifest.humanFacingRole = 'owner';
  f.manifest.agents = [
    { id: 'owner', role: 'owner', team: 'main' },
    { id: 'lead-1', role: 'lead', team: 'main' },
    { id: 'eng-1', role: 'engineer', team: 'main' },
    { id: 'eng-2', role: 'engineer', team: 'main' },
  ];
  f.setTeams({
    templates: {
      crew: {
        memberSlots: [{ role: 'lead', count: 1 }, { role: 'engineer', count: 1, maxCount: 2, profile: 'p' }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 3, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['task'], retirePolicy: { mode: 'idle' },
      },
    },
    taskKinds: { task: { template: 'crew' } },
    caps: { maxTeams: 2, maxMembersPerTeam: 3, maxActiveAssignments: 4,
      maxTeamsPerOwner: 2, maxClaimsPerAssignment: 2, meshMaxRounds: 2 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true, compose: { templates: ['crew'] },
        scale: { templates: ['crew'], scope: 'all' }, retireOwn: 'all' },
      lead: {}, engineer: {},
    },
    launchProfiles: {
      p: { kind: 'pi', executable: 'pi', model: 'deepseek/deepseek-flash', cwd: f.root,
        arguments: [], timeoutMs: 30000 },
    },
  });
  const store = f.open(new FakeLaunch(), new FakePanes(), new FakeTerminator());
  const owner = store.bind('owner', 'owner-session');
  const composed = store.execute(owner, { op: 'team.compose', requestId: 'compose-profile',
    template: 'crew', size: 2, reason: 'profile default test', launch: false }) as any;
  const scaled = store.execute(owner, { op: 'team.scale', requestId: 'scale-profile',
    team: composed.result.team.id, add: { agent: 'eng-2', role: 'engineer' },
    reason: 'scale without profile', launch: true }) as any;
  const row = store.database.get('SELECT profile FROM launches WHERE agent=?', 'eng-2') as { profile?: string } | undefined;
  assert.equal(row?.profile, 'p');
  assert.ok(scaled.result.launches?.length >= 1);
  store.close();
});
