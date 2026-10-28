import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { OrgMutationEnvelopeSchema } from '../src/types/protocol.ts';
import { loadActiveConfiguration } from '../src/loader/index.ts';
import { rebindPolicyTo } from '../src/storage/database.ts';
import { fixture } from './helpers.ts';
import type { CloseTarget, Launcher, LaunchInput, PaneProvider, SessionTerminator } from '../src/types/org.ts';

function teams(root: string): any {
  return {
    version: 1,
    templates: {
      pipeline: {
        memberSlots: [{ role: 'lead', count: 1, profile: 'provisioned' },
          { role: 'worker', count: 1, maxCount: 2, profile: 'provisioned' }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 1, maxMembers: 3, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'idle' },
      },
    },
    taskKinds: { implement: { template: 'pipeline' } },
    caps: { maxTeams: 4, maxMembersPerTeam: 3, maxActiveAssignments: 4, maxTeamsPerOwner: 4,
      maxClaimsPerAssignment: 2, meshMaxRounds: 1 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true, compose: { templates: ['pipeline'] },
        scale: { templates: ['pipeline'], scope: 'all' }, retireOwn: 'all' },
      lead: { mayAssign: true, mayDispatch: true,
        scale: { templates: ['pipeline'], scope: 'all' }, retireOwn: 'none' },
      worker: { mayAssign: false, mayDispatch: false, retireOwn: 'none' },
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
class FakeTerminator implements SessionTerminator {
  calls: CloseTarget[] = [];
  close(target: CloseTarget) { this.calls.push(target); }
}
function orgFixture(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  f.manifest.roles.lead = { sendTo: [] };
  f.manifest.agents = f.manifest.agents.filter(agent => agent.id !== 'worker');
  f.manifest.agents.push(
    { id: 'lead1', role: 'lead', team: 'main' },
    { id: 'worker1', role: 'worker', team: 'main' },
    { id: 'worker2', role: 'worker', team: 'main' },
  );
  f.setTeams(teams(f.root));
  return f;
}
const compose = (requestId: string, extra: Record<string, unknown> = {}) => ({ op: 'team.compose' as const,
  requestId, template: 'pipeline', size: 2, reason: 'hardening probe', launch: false, ...extra });

test('scale-add can grow into the template maxCount headroom', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('grow'))).result.team!;
  const grown = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.scale', requestId: 'grow-2', team: team.id,
    add: { agent: 'worker2', role: 'worker', profile: 'provisioned' }, reason: 'demand grew', launch: false,
  })).result.team!;
  assert.equal(grown.memberCount, 3);
  store.close();
});

test('scale-remove refuses the caller own live attempt', t => {
  const f = orgFixture(t), panes = new FakePanes(), term = new FakeTerminator();
  const store = f.open(new FakeLaunch(), panes, term), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('own', { launch: true }))).result.team!;
  const lead = store.bind('lead1', 'lead');
  assert.throws(() => store.execute(lead, { op: 'team.scale', requestId: 'self-remove',
    team: team.id, remove: 'lead1', reason: 'self' }),
  { code: 'CONFLICT', message: /own live attempt/ });
  assert.equal(term.calls.length, 0);
  store.close();
});

test('scale-remove refuses a member with an unresolved launch', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('pending'))).result.team!;
  store.release(owner);
  store.close();
  const database = new DatabaseSync(join(f.root, '.pi/manifold/state/manifold.sqlite'));
  try {
    database.prepare("INSERT INTO creation_intents(id,team,template,members_json,proposed_by,state,reconciled_outcome) VALUES(?,?,?,?,?,?,?)")
      .run('intent-1', team.id, 'pipeline', '[]', 'human', 'launch_requested', null);
    database.prepare('INSERT INTO launches(id,intent,team,agent,purpose,profile,name,pane,state,requested_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run('launch-1', 'intent-1', team.id, 'lead1', 'create', 'provisioned', 'x', '', 'requested', Date.now(), Date.now());
  } finally { database.close(); }
  const reopened = f.open(), actor = reopened.bind('human', 'owner-2');
  assert.throws(() => reopened.execute(actor, { op: 'team.scale', requestId: 'pending-remove',
    team: team.id, remove: 'lead1', reason: 'pending launch' }),
  { code: 'CONFLICT', message: /unresolved launch/ });
  reopened.close();
});

test('team.drain is refused while a member release is planned', t => {
  const f = orgFixture(t), panes = new FakePanes(), term = new FakeTerminator();
  const store = f.open(new FakeLaunch(), panes, term), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('drain-pending', { launch: true }))).result.team!;
  store.database.run("UPDATE provisioned_panes SET release_state='planned', release_actor='other'," +
    ' release_request=?, release_lease_until=? WHERE team=? AND agent=?',
    'other-1', Date.now() + 60_000, team.id, 'lead1');
  assert.throws(() => store.execute(owner, { op: 'team.drain', requestId: 'drain-now', team: team.id }),
    { code: 'CONFLICT', message: /release is in progress/ });
  // An abandoned intent must not deadlock the team once its lease has expired.
  store.database.run('UPDATE provisioned_panes SET release_lease_until=? WHERE team=?', Date.now() - 1_000, team.id);
  OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.drain', requestId: 'drain-after-lease', team: team.id }));
  store.close();
});

test('a rebind cannot move the human-facing role', t => {
  const f = orgFixture(t);
  const store = f.open(), owner = store.bind('human', 'owner');
  store.release(owner); store.close();
  const database = new DatabaseSync(join(f.root, '.pi/manifold/state/manifold.sqlite'));
  try { database.prepare("UPDATE metadata SET human_role='lead' WHERE singleton=1").run(); }
  finally { database.close(); }
  assert.throws(() => rebindPolicyTo(f.root, loadActiveConfiguration(f.root), 'move owner'),
    { code: 'CONFLICT', message: /cannot change the human-facing role/ });
});

test('creation intents are immutable', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('intent'))).result.team!;
  store.close();
  const database = new DatabaseSync(join(f.root, '.pi/manifold/state/manifold.sqlite'));
  try {
    database.prepare("INSERT INTO creation_intents(id,team,template,members_json,proposed_by,state,reconciled_outcome) VALUES(?,?,?,?,?,?,?)")
      .run('intent-immutable', team.id, 'pipeline', '[]', 'human', 'reconciled', 'success');
    assert.throws(() => database.prepare("UPDATE creation_intents SET proposed_by='worker1' WHERE id='intent-immutable'").run(),
      /immutable creation intent/);
  } finally { database.close(); }
});
