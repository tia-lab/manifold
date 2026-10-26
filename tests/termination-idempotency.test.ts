import test from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LaunchError } from '../src/errors.ts';
import { OrgMutationEnvelopeSchema } from '../src/types/protocol.ts';
import type { CloseTarget, LaunchInput, Launcher, PaneProvider, SessionTerminator } from '../src/types/org.ts';
import { fixture } from './helpers.ts';

function blueprint(root: string): any {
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
      lead: { mayAssign: true, mayDispatch: true, mayCreateTeam: ['pipeline'], mayScaleTeam: true, mayRetireTeam: true, mayProposeTemplate: false },
      worker: { mayAssign: false, mayDispatch: false, mayCreateTeam: [], mayScaleTeam: false, mayRetireTeam: false, mayProposeTemplate: false },
    },
    launchProfiles: { provisioned: { kind: 'pi', executable: 'pi', model: 'openai-codex/gpt-6.1-sol',
      cwd: root, arguments: [], timeoutMs: 30000 } },
  };
}
function orgFixture(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  f.manifest.maxActiveAttempts = 12;
  for (const role of ['lead', 'worker']) f.manifest.roles[role] = { sendTo: [] };
  f.manifest.agents.push({ id: 'lead1', role: 'lead', team: 'main' }, { id: 'worker1', role: 'worker', team: 'main' });
  f.manifest.teams = true; f.save();
  writeFileSync(join(f.root, '.pi/manifold/teams.json'), JSON.stringify(blueprint(realpathSync(f.root))));
  return f;
}
class FakePanes implements PaneProvider {
  calls = 0;
  provide() { this.calls++; const n = 90 + this.calls; return { pane: 'w9:p' + n, tab: 'w9:t' + n }; }
  renameTab() { /* not used here */ }
}
class FakeLaunch implements Launcher {
  launch(input: LaunchInput) {
    return { name: input.name, pane: input.pane ?? input.profile.pane ?? '', status: 'idle' };
  }
}
class FakeTerminator implements SessionTerminator {
  calls: CloseTarget[] = [];
  closed = new Set<string>();
  fail = false;
  close(target: CloseTarget) {
    this.calls.push(target);
    if (this.fail) throw new LaunchError('permission denied closing pane', false);
    for (const pane of target.panes) {
      if (this.closed.has(pane)) throw new LaunchError(
        'Herdr command failed: {"error":{"code":"pane_not_found","message":"pane ' + pane + ' not found"}}', false);
      this.closed.add(pane);
    }
    for (const tab of target.tabs) {
      if (this.closed.has(tab)) throw new LaunchError(
        'Herdr command failed: {"error":{"code":"tab_not_found","message":"tab ' + tab + ' not found"}}', false);
      this.closed.add(tab);
    }
  }
}
const roster = [{ agent: 'lead1', role: 'lead', profile: 'provisioned' },
  { agent: 'worker1', role: 'worker', profile: 'provisioned' }];
const create = (requestId: string) => ({ op: 'team.create', requestId, template: 'pipeline',
  members: roster, reason: 'termination-idempotency probe', launch: true } as const);
const panesFor = (store: any, team: string) => store.database
  .all('SELECT pane,closed_at,closed_by,close_request FROM provisioned_panes WHERE team=? ORDER BY pane', team)
  .map((row: any) => ({ pane: String(row.pane), closedAt: row.closed_at === null ? null : Number(row.closed_at),
    closedBy: row.closed_by === null ? null : String(row.closed_by),
    closeRequest: row.close_request === null ? null : String(row.close_request) }));

test('an already-absent pane is recorded closed and exact replay is idempotent', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new FakeTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, create('create-absent'))).result.team!.id;
  const provisioned = panesFor(store, team);
  assert.equal(provisioned.length, 2);
  store.execute(owner, { op: 'team.drain', requestId: 'drain-absent', team });
  terminator.closed.add(provisioned[0].pane); // externally closed before retirement
  store.execute(owner, { op: 'team.retire', requestId: 'retire-absent', team });
  assert.equal(String(store.database.get('SELECT state FROM teams WHERE id=?', team)!.state), 'retired');
  const recorded = panesFor(store, team);
  assert.ok(recorded.every((row: any) => row.closedAt !== null && row.closedBy === 'human' &&
    row.closeRequest === 'retire-absent'));
  const calls = terminator.calls.length;
  const replay = OrgMutationEnvelopeSchema.parse(store.execute(owner,
    { op: 'team.retire', requestId: 'retire-absent', team })).result;
  assert.equal(replay.team!.state, 'retired');
  assert.equal(terminator.calls.length, calls, 'exact replay never re-closes');
});

test('a genuine terminator failure still refuses and records nothing', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new FakeTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, create('create-genuine'))).result.team!.id;
  store.execute(owner, { op: 'team.drain', requestId: 'drain-genuine', team });
  terminator.fail = true;
  assert.throws(() => store.execute(owner, { op: 'team.retire', requestId: 'retire-genuine', team }),
    { code: 'STORAGE_UNAVAILABLE' });
  assert.equal(String(store.database.get('SELECT state FROM teams WHERE id=?', team)!.state), 'draining');
  assert.ok(panesFor(store, team).every((row: any) => row.closedAt === null));
});
