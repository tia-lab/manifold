import test from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LaunchError } from '../src/errors.ts';
import { OrgMutationEnvelopeSchema } from '../src/types/protocol.ts';
import type {
  CloseTarget, LaunchInput, Launcher, PaneProvider, SessionTerminator,
} from '../src/types/org.ts';
import { fixture } from './helpers.ts';

function teamsBlueprint(root: string): any {
  return {
    version: 1,
    templates: {
      pipeline: {
        memberSlots: [{ role: 'lead', count: 1 }, { role: 'worker', count: 2 }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 3, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'owner' },
      },
    },
    taskKinds: { implement: { template: 'pipeline' } },
    caps: { maxTeams: 4, maxMembersPerTeam: 3, maxActiveAssignments: 4, maxClaimsPerAssignment: 4, meshMaxRounds: 2 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true, mayCreateTeam: ['pipeline'], mayScaleTeam: true, mayRetireTeam: true, mayProposeTemplate: true },
      lead: { mayAssign: true, mayDispatch: true, mayCreateTeam: ['pipeline'], mayScaleTeam: true, mayRetireTeam: true, mayProposeTemplate: false },
      worker: { mayAssign: false, mayDispatch: false, mayCreateTeam: [], mayScaleTeam: false, mayRetireTeam: false, mayProposeTemplate: false },
    },
    launchProfiles: {
      provisioned: { kind: 'pi', executable: 'pi', model: 'openai-codex/gpt-6.1-sol',
        cwd: root, arguments: [], timeoutMs: 30000 },
      pinned: { kind: 'pi', executable: 'pi', model: 'openai-codex/gpt-6.1-sol',
        cwd: root, arguments: [], pane: 'w9:p2', timeoutMs: 30000 },
    },
  };
}
function orgFixture(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  f.manifest.maxActiveAttempts = 12;
  for (const role of ['lead', 'worker']) f.manifest.roles[role] = { sendTo: [] };
  f.manifest.agents.push(
    { id: 'lead1', role: 'lead', team: 'main' },
    { id: 'lead2', role: 'lead', team: 'main' },
    { id: 'worker1', role: 'worker', team: 'main' },
    { id: 'worker2', role: 'worker', team: 'main' },
    { id: 'worker3', role: 'worker', team: 'main' },
  );
  f.manifest.teams = true; f.save();
writeFileSync(join(f.root, '.pi/manifold/teams.json'), JSON.stringify(teamsBlueprint(realpathSync(f.root))));
  return f;
}
const roster = [
  { agent: 'lead1', role: 'lead', profile: 'provisioned' },
  { agent: 'worker1', role: 'worker', profile: 'provisioned' },
];
const second = [
  { agent: 'lead2', role: 'lead', profile: 'provisioned' },
  { agent: 'worker2', role: 'worker', profile: 'provisioned' },
];
class FakePanes implements PaneProvider {
  calls: Array<{ team: string; label: string }> = [];
  sharedLeadTab = false;
  provide(team: string, label: string) {
    this.calls.push({ team, label });
    const n = 90 + this.calls.length;
    return { pane: 'w9:p' + n, tab: this.sharedLeadTab && label === 'lead' ? 'w9:t1' : 'w9:t' + n };
  }
  renameTab() { /* scale relabel is covered in provision-3e */ }
}
class FakeLaunch implements Launcher {
  calls: LaunchInput[] = [];
  launch(input: LaunchInput) {
    this.calls.push(input);
    return { name: input.name, pane: input.pane ?? input.profile.pane ?? '', status: 'idle' };
  }
}
class FakeTerminator implements SessionTerminator {
  calls: CloseTarget[] = [];
  mode: 'ok' | 'fail' = 'ok';
  close(target: CloseTarget) {
    this.calls.push(target);
    if (this.mode === 'fail') throw new LaunchError('simulated close failure', false);
  }
}
const createTeam = (requestId: string, members = roster) => ({ op: 'team.create', requestId,
  template: 'pipeline', members, reason: '3f probe', launch: true } as const);
const rows = (store: any, team: string) => store.database
  .all('SELECT pane,tab,closed_at,closed_by,close_request FROM provisioned_panes WHERE team=? ORDER BY pane', team)
  .map((row: any) => ({ pane: String(row.pane), tab: String(row.tab),
    closedAt: row.closed_at === null ? null : Number(row.closed_at),
    closedBy: row.closed_by === null ? null : String(row.closed_by),
    closeRequest: row.close_request === null ? null : String(row.close_request) }));

test('retiring a team closes exactly the panes and tabs it provisioned', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new FakeTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  const created = OrgMutationEnvelopeSchema.parse(store.execute(owner, createTeam('create-3f'))).result;
  const team = created.team!.id;
  assert.equal(panes.calls.length, 2);
  store.execute(owner, { op: 'team.drain', requestId: 'drain-3f', team });
  assert.equal(terminator.calls.length, 0, 'drain closes nothing');
  const retired = OrgMutationEnvelopeSchema.parse(store.execute(owner,
    { op: 'team.retire', requestId: 'retire-3f', team })).result;
  assert.equal(retired.team!.state, 'retired');
  assert.equal(terminator.calls.length, 1);
  assert.deepEqual([...terminator.calls[0].panes].sort(), ['w9:p91', 'w9:p92']);
  assert.deepEqual([...terminator.calls[0].tabs].sort(), ['w9:t91', 'w9:t92']);
  const recorded = rows(store, team);
  assert.equal(recorded.length, 2);
  assert.deepEqual(recorded.map((row: any) => row.pane), ['w9:p91', 'w9:p92']);
  assert.ok(recorded.every((row: any) => row.closedAt !== null && row.closedBy === 'human' &&
    row.closeRequest === 'retire-3f'));
  const detail = String(store.database.get(
    "SELECT detail FROM teams_history WHERE team=? AND event='retired'", team)!.detail);
  assert.match(detail, /zero active assignments; closed 2 pane\(s\) and 2 tab\(s\)/);
});

test('a pinned-pane profile is never closed by termination', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new FakeTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  const members = roster.map(member => ({ ...member, profile: 'pinned' }));
  const created = OrgMutationEnvelopeSchema.parse(store.execute(owner, createTeam('create-pinned-3f', members))).result;
  const team = created.team!.id;
  assert.equal(panes.calls.length, 0);
  store.execute(owner, { op: 'team.drain', requestId: 'drain-pinned-3f', team });
  store.execute(owner, { op: 'team.retire', requestId: 'retire-pinned-3f', team });
  assert.equal(terminator.calls.length, 0, 'a pinned pane is not ours to close');
  assert.equal(rows(store, team).length, 0);
});

test('a shared tab stays open while another team still owns a pane in it', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new FakeTerminator();
  panes.sharedLeadTab = true;
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  const first = OrgMutationEnvelopeSchema.parse(store.execute(owner, createTeam('create-a', roster))).result;
  const other = OrgMutationEnvelopeSchema.parse(store.execute(owner, createTeam('create-b', second))).result;
  for (const team of [first.team!.id, other.team!.id])
    store.execute(owner, { op: 'team.drain', requestId: 'drain-' + team, team });
  store.execute(owner, { op: 'team.retire', requestId: 'retire-a', team: first.team!.id });
  assert.equal(terminator.calls.length, 1);
  assert.ok(!terminator.calls[0].tabs.includes('w9:t1'), 'the shared lead tab still hosts another team');
  assert.ok(terminator.calls[0].tabs.length > 0, 'its exclusive tab is reclaimed');
  store.execute(owner, { op: 'team.retire', requestId: 'retire-b', team: other.team!.id });
  assert.equal(terminator.calls.length, 2);
  assert.ok(terminator.calls[1].tabs.includes('w9:t1'), 'the last owner reclaims the shared tab');
  assert.ok(!terminator.calls[1].panes.some(pane => terminator.calls[0].panes.includes(pane)),
    'a team never closes panes of another team');
});

test('termination is idempotent, replay-safe and append-only', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new FakeTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  const created = OrgMutationEnvelopeSchema.parse(store.execute(owner, createTeam('create-once'))).result;
  const team = created.team!.id;
  store.execute(owner, { op: 'team.drain', requestId: 'drain-once', team });
  store.execute(owner, { op: 'team.retire', requestId: 'retire-once', team });
  assert.equal(terminator.calls.length, 1);
  const replay = OrgMutationEnvelopeSchema.parse(store.execute(owner,
    { op: 'team.retire', requestId: 'retire-once', team })).result;
  assert.equal(replay.team!.state, 'retired');
  assert.equal(terminator.calls.length, 1, 'a replay never re-closes');
  assert.throws(() => store.execute(owner, { op: 'team.retire', requestId: 'retire-twice', team }),
    { code: 'CONFLICT' });
  assert.equal(terminator.calls.length, 1);
  const closed = rows(store, team)[0];
  assert.throws(() => store.database.run(
    'UPDATE provisioned_panes SET closed_at=? WHERE team=? AND pane=?', 1, team, closed.pane));
  assert.throws(() => store.database.run(
    "UPDATE provisioned_panes SET tab='w9:tX' WHERE team=? AND pane=?", team, closed.pane));
  assert.equal(rows(store, team)[0].tab, closed.tab);
});

test('retire refuses to close while an active assignment still owns the work', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new FakeTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  const created = OrgMutationEnvelopeSchema.parse(store.execute(owner, createTeam('create-work'))).result;
  const team = created.team!.id;
  const task = OrgMutationEnvelopeSchema.parse(store.execute(owner,
    { op: 'task.create', requestId: 'task-3f', feature: 'f1', kind: 'implement', body: 'work' })).result.task!;
  const assignment = OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'assign',
    requestId: 'assign-3f', task: task.id, team, goal: 'g', acceptance: 'a' })).result.assignment!;
  store.execute(owner, { op: 'team.drain', requestId: 'drain-work', team });
  assert.throws(() => store.execute(owner, { op: 'team.retire', requestId: 'retire-work', team }),
    { code: 'CONFLICT' });
  assert.equal(terminator.calls.length, 0);
  assert.equal(String(store.database.get('SELECT state FROM teams WHERE id=?', team)!.state), 'draining');
  store.execute(owner, { op: 'fail', requestId: 'fail-3f', assignment: assignment.id,
    reason: 'cancelled for retirement', outcome: 'cancelled' });
  store.execute(owner, { op: 'team.retire', requestId: 'retire-work', team });
  assert.equal(terminator.calls.length, 1);
});

test('retire refuses to close a pane whose agent attempt is still live', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new FakeTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  const created = OrgMutationEnvelopeSchema.parse(store.execute(owner, createTeam('create-live'))).result;
  const team = created.team!.id;
  const member = store.bind('lead1', 'lead');
  store.execute(owner, { op: 'team.drain', requestId: 'drain-live', team });
  assert.throws(() => store.execute(owner, { op: 'team.retire', requestId: 'retire-live', team }),
    { code: 'CONFLICT' });
  assert.equal(terminator.calls.length, 0);
  assert.equal(String(store.database.get('SELECT state FROM teams WHERE id=?', team)!.state), 'draining');
  assert.ok(rows(store, team).every((row: any) => row.closedAt === null));
  store.release(member);
  store.execute(owner, { op: 'team.retire', requestId: 'retire-live', team });
  assert.equal(terminator.calls.length, 1);
  assert.ok(rows(store, team).every((row: any) => row.closedAt !== null));
});

test('a failing terminator fails closed and leaves the team draining for a retry', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new FakeTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  const created = OrgMutationEnvelopeSchema.parse(store.execute(owner, createTeam('create-fail'))).result;
  const team = created.team!.id;
  store.execute(owner, { op: 'team.drain', requestId: 'drain-fail', team });
  terminator.mode = 'fail';
  assert.throws(() => store.execute(owner, { op: 'team.retire', requestId: 'retire-fail', team }),
    { code: 'STORAGE_UNAVAILABLE' });
  assert.equal(String(store.database.get('SELECT state FROM teams WHERE id=?', team)!.state), 'draining');
  assert.ok(rows(store, team).every((row: any) => row.closedAt === null));
  terminator.mode = 'ok';
  store.execute(owner, { op: 'team.retire', requestId: 'retire-fail', team });
  assert.equal(terminator.calls.length, 2);
  assert.ok(rows(store, team).every((row: any) => row.closedAt !== null));
});

test('without an injected terminator retirement fails closed', t => {
  const f = orgFixture(t), panes = new FakePanes();
  const store = f.open(new FakeLaunch(), panes), owner = store.bind('human', 'owner');
  const created = OrgMutationEnvelopeSchema.parse(store.execute(owner, createTeam('create-bare'))).result;
  const team = created.team!.id;
  store.execute(owner, { op: 'team.drain', requestId: 'drain-bare', team });
  assert.throws(() => store.execute(owner, { op: 'team.retire', requestId: 'retire-bare', team }),
    { code: 'STORAGE_UNAVAILABLE' });
  assert.equal(String(store.database.get('SELECT state FROM teams WHERE id=?', team)!.state), 'draining');
  assert.ok(rows(store, team).every((row: any) => row.closedAt === null));
  assert.equal(Number(store.database.get(
    "SELECT COUNT(*) AS n FROM teams_history WHERE team=? AND event='retired'", team)!.n), 0);
});
