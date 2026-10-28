import test from 'node:test';
import assert from 'node:assert/strict';
import { OrgMutationEnvelopeSchema } from '../src/types/protocol.ts';
import { fixture } from './helpers.ts';
import type { Launcher, LaunchInput, PaneProvider, SessionTerminator } from '../src/types/org.ts';

class Panes implements PaneProvider {
  calls = 0;
  provide() { this.calls += 1; return { pane: 'w9:p' + (95 + this.calls), tab: 'w9:t' + (95 + this.calls) }; }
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
    { id: 'worker1', role: 'worker', team: 'main' });
  f.setTeams(teams(f.root));
  return f;
}
const compose = (requestId: string, name: string) => ({
  op: 'team.compose' as const, requestId, template: 'pipeline', size: 2, name, reason: 'archive probe', launch: false });
const history = (store: any, team: string, event: string) =>
  Number(store.database.get('SELECT COUNT(*) AS n FROM teams_history WHERE team=? AND event=?', team, event)!.n);

test('a retired team releases its name when archived', t => {
  const f = orgFixture(t);
  const store = f.open(new Launch(), new Panes(), new Terminator()), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('crew-1', 'crew'))).result.team!;
  // Active holder: no archive remedy.
  assert.throws(() => store.execute(owner, compose('crew-2', 'crew')),
    { code: 'CONFLICT', message: /pick another name/ });
  OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.drain', requestId: 'drain', team: team.id }));
  OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.retire', requestId: 'retire', team: team.id }));
  // Retired holder: archive is the remedy.
  assert.throws(() => store.execute(owner, compose('crew-3', 'crew')),
    { code: 'CONFLICT', message: /retired team .*archive it or pick another name/ });
  const archived = OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.archive', requestId: 'archive', team: team.id })).result.team!;
  assert.equal(archived.state, 'archived');
  assert.notEqual(archived.archivedAt, null);
  const reused = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('crew-4', 'crew'))).result.team!;
  assert.equal(reused.name, 'crew');
  store.close();
});

test('archive is idempotent and only applies to retired teams', t => {
  const f = orgFixture(t);
  const store = f.open(new Launch(), new Panes(), new Terminator()), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('idem-1', 'idem'))).result.team!;
  assert.throws(() => store.execute(owner, { op: 'team.archive', requestId: 'too-early', team: team.id }),
    { code: 'CONFLICT', message: /Only a retired team can be archived/ });
  OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.drain', requestId: 'drain', team: team.id }));
  OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.retire', requestId: 'retire', team: team.id }));
  const first = OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.archive', requestId: 'a1', team: team.id }));
  const rows = history(store, team.id, 'archived');
  assert.equal(rows, 1);
  // Same requestId replays; a new requestId returns the team without a second history row.
  const replay = OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.archive', requestId: 'a1', team: team.id }));
  assert.equal(replay.result!.id, first.result!.id);
  const again = OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.archive', requestId: 'a2', team: team.id }));
  assert.equal(again.result!.team!.state, 'archived');
  assert.equal(history(store, team.id, 'archived'), 1);
  store.close();
});

test('org.teams reports archivedAt', t => {
  const f = orgFixture(t);
  const store = f.open(new Launch(), new Panes(), new Terminator()), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('list-1', 'listed'))).result.team!;
  OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.drain', requestId: 'drain', team: team.id }));
  OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.retire', requestId: 'retire', team: team.id }));
  OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.archive', requestId: 'archive', team: team.id }));
  const page = store.execute(owner, { op: 'org.teams', limit: 10 }) as any;
  const found = page.items.find((entry: any) => entry.id === team.id);
  assert.notEqual(found.archivedAt, null);
  assert.equal(found.state, 'archived');
  store.close();
});
