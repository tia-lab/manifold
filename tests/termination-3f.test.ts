import test from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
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
        memberSlots: [{ role: 'lead', count: 1, profile: 'provisioned' },
          { role: 'worker', count: 3, profile: 'provisioned' }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 4, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'owner' },
      },
      pinned: {
        memberSlots: [{ role: 'lead', count: 1, profile: 'pinned' },
          { role: 'worker', count: 2, profile: 'pinned' }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 3, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'owner' },
      },
    },
    taskKinds: { implement: { template: 'pipeline' } },
    caps: { maxTeams: 4, maxMembersPerTeam: 4, maxActiveAssignments: 4, maxClaimsPerAssignment: 4, meshMaxRounds: 2 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true, compose: { templates: ['pipeline', 'pinned'] }, scale: { templates: ['pipeline'], scope: 'all' }, retireOwn: 'all' },
      lead: { mayAssign: true, mayDispatch: true, compose: { templates: ['pipeline', 'pinned'] }, scale: { templates: ['pipeline'], scope: 'all' }, retireOwn: 'all' },
      worker: { mayAssign: false, mayDispatch: false, retireOwn: 'none' },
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
  f.limits.maxActiveAttempts = 12;
  for (const role of ['lead', 'worker']) f.manifest.roles[role] = { sendTo: [] };
  f.manifest.agents = f.manifest.agents.filter(agent => agent.id !== 'worker')
  f.manifest.agents.push(
    { id: 'lead1', role: 'lead', team: 'main' },
    { id: 'lead2', role: 'lead', team: 'main' },
    { id: 'worker1', role: 'worker', team: 'main' },
    { id: 'worker2', role: 'worker', team: 'main' },
    { id: 'worker3', role: 'worker', team: 'main' },
  );
  f.manifest.agents = f.manifest.agents.map(agent => agent.id === 'human' ? { ...agent, role: 'lead' } : agent);
  // Allocation prefers real team members: keep the bound owner last in the pool.
  f.manifest.agents.sort((a, b) => (a.id === 'human' ? 1 : 0) - (b.id === 'human' ? 1 : 0));
  f.manifest.humanFacingRole = 'lead';
  f.setTeams(teamsBlueprint(realpathSync(f.root)));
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
class ProbeTerminator implements SessionTerminator {
  store: any;
  probe!: DatabaseSync;
  calls = 0;
  close() {
    assert.equal(Boolean(this.store.database.db.isTransaction), false,
      'external close must run outside the write transaction');
    this.probe.prepare('INSERT INTO termination_probe(value) VALUES(?)').run('external');
    this.calls += 1;
  }
}
const createTeam = (requestId: string, members = roster, template = 'pipeline') => ({ op: 'team.compose', requestId,
  template, size: members.length, reason: '3f probe', launch: true } as const);
const rows = (store: any, team: string) => store.database
  .all('SELECT pane,tab,closed_at,closed_by,close_request FROM provisioned_panes WHERE team=? ORDER BY pane', team)
  .map((row: any) => ({ pane: String(row.pane), tab: String(row.tab),
    closedAt: row.closed_at === null ? null : Number(row.closed_at),
    closedBy: row.closed_by === null ? null : String(row.closed_by),
    closeRequest: row.close_request === null ? null : String(row.close_request) }));
const attempt = (store: any, agent: string) => store.database.get(
  'SELECT id,ended_at FROM attempts WHERE agent=? ORDER BY started_at DESC LIMIT 1', agent);
const coordinatorRows = (store: any, team: string) => store.database.all(
  'SELECT * FROM coordinator_releases WHERE team=? ORDER BY agent', team);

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
  const created = OrgMutationEnvelopeSchema.parse(store.execute(owner, createTeam('create-pinned-3f', members, 'pinned'))).result;
  const team = created.team!.id;
  assert.equal(panes.calls.length, 0);
  store.execute(owner, { op: 'team.drain', requestId: 'drain-pinned-3f', team });
  store.execute(owner, { op: 'team.retire', requestId: 'retire-pinned-3f', team });
  assert.equal(terminator.calls.length, 0, 'a pinned pane is not ours to close');
  assert.equal(rows(store, team).length, 0);
  assert.equal(Number(store.database.get('SELECT COUNT(*) AS n FROM coordinator_releases')!.n), 0);
});

test('a shared tab stays open while another team still owns a pane in it', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new FakeTerminator();
  panes.sharedLeadTab = true;
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  const first = OrgMutationEnvelopeSchema.parse(store.execute(owner, createTeam('create-a', roster))).result;
  const other = OrgMutationEnvelopeSchema.parse(store.execute(owner, createTeam('create-b', second))).result;
  const otherMember = store.bind('lead2', 'lead');
  for (const team of [first.team!.id, other.team!.id])
    store.execute(owner, { op: 'team.drain', requestId: 'drain-' + team, team });
  store.execute(owner, { op: 'team.retire', requestId: 'retire-a', team: first.team!.id });
  assert.equal(terminator.calls.length, 1);
  assert.ok(!terminator.calls[0].tabs.includes('w9:t1'), 'the shared lead tab still hosts another team');
  assert.ok(terminator.calls[0].tabs.length > 0, 'its exclusive tab is reclaimed');
  assert.equal(attempt(store, 'lead2').ended_at, null, 'another team\'s live session must stay untouched');
  assert.equal(coordinatorRows(store, first.team!.id).length, 0);
  store.execute(owner, { op: 'team.retire', requestId: 'retire-b', team: other.team!.id });
  assert.equal(terminator.calls.length, 2);
  assert.ok(terminator.calls[1].tabs.includes('w9:t1'), 'the last owner reclaims the shared tab');
  assert.ok(!terminator.calls[1].panes.some(pane => terminator.calls[0].panes.includes(pane)),
    'a team never closes panes of another team');
  assert.notEqual(attempt(store, 'lead2').ended_at, null);
  assert.equal(coordinatorRows(store, other.team!.id).length, 1);
  assert.equal(coordinatorRows(store, other.team!.id)[0].attempt, otherMember.attemptId);
});

test('termination is idempotent, replay-safe and append-only', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new FakeTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  const created = OrgMutationEnvelopeSchema.parse(store.execute(owner, createTeam('create-once'))).result;
  const team = created.team!.id;
  const member = store.bind('lead1', 'lead');
  store.execute(owner, { op: 'team.drain', requestId: 'drain-once', team });
  store.execute(owner, { op: 'team.retire', requestId: 'retire-once', team });
  assert.equal(terminator.calls.length, 1);
  assert.notEqual(attempt(store, 'lead1').ended_at, null);
  assert.equal(coordinatorRows(store, team).length, 1);
  assert.equal(coordinatorRows(store, team)[0].attempt, member.attemptId);
  const replay = OrgMutationEnvelopeSchema.parse(store.execute(owner,
    { op: 'team.retire', requestId: 'retire-once', team })).result;
  assert.equal(replay.team!.state, 'retired');
  assert.equal(terminator.calls.length, 1, 'a replay never re-closes');
  assert.equal(coordinatorRows(store, team).length, 1, 'a replay never duplicates the coordinator audit');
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
  const member = store.bind('lead1', 'lead');
  const task = OrgMutationEnvelopeSchema.parse(store.execute(owner,
    { op: 'task.create', requestId: 'task-3f', feature: 'f1', kind: 'implement', body: 'work' })).result.task!;
  const assignment = OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'assign',
    requestId: 'assign-3f', task: task.id, team, goal: 'g', acceptance: 'a' })).result.assignment!;
  store.execute(owner, { op: 'team.drain', requestId: 'drain-work', team });
  assert.throws(() => store.execute(owner, { op: 'team.retire', requestId: 'retire-work', team }),
    { code: 'CONFLICT' });
  assert.equal(terminator.calls.length, 0);
  assert.equal(String(store.database.get('SELECT state FROM teams WHERE id=?', team)!.state), 'draining');
  assert.equal(attempt(store, 'lead1').ended_at, null, 'non-terminal work must not end the live attempt');
  assert.equal(coordinatorRows(store, team).length, 0);
  store.execute(owner, { op: 'fail', requestId: 'fail-3f', assignment: assignment.id,
    reason: 'cancelled for retirement', outcome: 'cancelled' });
  store.execute(owner, { op: 'team.retire', requestId: 'retire-work', team });
  assert.equal(terminator.calls.length, 1);
  assert.notEqual(attempt(store, 'lead1').ended_at, null);
  assert.equal(coordinatorRows(store, team).length, 1);
  assert.equal(coordinatorRows(store, team)[0].attempt, member.attemptId);
});

test('a coordinator retires a drained team with a live member session and records only its own release audit', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new FakeTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  const created = OrgMutationEnvelopeSchema.parse(store.execute(owner, createTeam('create-live'))).result;
  const team = created.team!.id;
  const member = store.bind('lead1', 'lead');
  store.execute(owner, { op: 'team.drain', requestId: 'drain-live', team });
  store.execute(owner, { op: 'team.retire', requestId: 'retire-live', team });
  assert.equal(terminator.calls.length, 1);
  assert.equal(String(store.database.get('SELECT state FROM teams WHERE id=?', team)!.state), 'retired');
  assert.ok(rows(store, team).every((row: any) => row.closedAt !== null));
  assert.notEqual(attempt(store, 'lead1').ended_at, null);
  const audit = coordinatorRows(store, team);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].agent, 'lead1');
  assert.equal(audit[0].attempt, member.attemptId);
  assert.equal(audit[0].released_by, 'human');
  assert.equal(audit[0].request_id, 'retire-live');
  assert.equal(Number(store.database.get('SELECT COUNT(*) AS n FROM releases')!.n), 0,
    'the operator release audit stays separate');
  const replay = OrgMutationEnvelopeSchema.parse(store.execute(owner,
    { op: 'team.retire', requestId: 'retire-live', team })).result;
  assert.equal(replay.team!.state, 'retired');
  assert.equal(terminator.calls.length, 1);
  assert.equal(coordinatorRows(store, team).length, 1);
});

test('a failing terminator fails closed and leaves the team draining for a retry', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new FakeTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  const created = OrgMutationEnvelopeSchema.parse(store.execute(owner, createTeam('create-fail'))).result;
  const team = created.team!.id;
  const member = store.bind('lead1', 'lead');
  store.execute(owner, { op: 'team.drain', requestId: 'drain-fail', team });
  terminator.mode = 'fail';
  assert.throws(() => store.execute(owner, { op: 'team.retire', requestId: 'retire-fail', team }),
    { code: 'STORAGE_UNAVAILABLE' });
  assert.equal(String(store.database.get('SELECT state FROM teams WHERE id=?', team)!.state), 'draining');
  assert.ok(rows(store, team).every((row: any) => row.closedAt === null));
  assert.equal(attempt(store, 'lead1').ended_at, null, 'a failed stop must not end the attempt');
  assert.equal(coordinatorRows(store, team).length, 0, 'a failed stop must not write the coordinator audit');
  terminator.mode = 'ok';
  store.execute(owner, { op: 'team.retire', requestId: 'retire-fail', team });
  assert.equal(terminator.calls.length, 2);
  assert.ok(rows(store, team).every((row: any) => row.closedAt !== null));
  assert.notEqual(attempt(store, 'lead1').ended_at, null);
  assert.equal(coordinatorRows(store, team).length, 1);
  assert.equal(coordinatorRows(store, team)[0].attempt, member.attemptId);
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

test('external close runs outside the write transaction and does not block a concurrent writer', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new ProbeTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  const probe = new DatabaseSync((store.database.db as any).location(), { timeout: 50 });
  t.after(() => probe.close());
  probe.exec('CREATE TABLE IF NOT EXISTS termination_probe(value TEXT) STRICT');
  terminator.store = store;
  terminator.probe = probe;
  const created = OrgMutationEnvelopeSchema.parse(store.execute(owner, createTeam('create-outside'))).result;
  const team = created.team!.id;
  store.execute(owner, { op: 'team.drain', requestId: 'drain-outside', team });
  store.execute(owner, { op: 'team.retire', requestId: 'retire-outside', team });
  assert.equal(terminator.calls, 1);
  assert.equal(Number(probe.prepare('SELECT COUNT(*) AS n FROM termination_probe').get()!.n), 1,
    'the concurrent probe write succeeded while the external close ran');
  assert.ok(rows(store, team).every((row: any) => row.closedAt !== null));
  assert.equal(String(store.database.get('SELECT state FROM teams WHERE id=?', team)!.state), 'retired');
});

const roster4 = [
  { agent: 'lead1', role: 'lead', profile: 'provisioned' },
  { agent: 'worker1', role: 'worker', profile: 'provisioned' },
  { agent: 'worker2', role: 'worker', profile: 'provisioned' },
  { agent: 'worker3', role: 'worker', profile: 'provisioned' },
];

// Reproduces a real close: each killed session releases its own attempt.
class AttemptEndingTerminator implements SessionTerminator {
  store: any;
  calls: CloseTarget[] = [];
  endAgents: string[] | null = null;
  operatorAgents = new Set<string>();
  afterEffect?: () => void;
  close(target: CloseTarget) {
    assert.equal(Boolean(this.store.database.db.isTransaction), false,
      'external close must run outside the write transaction');
    this.calls.push(target);
    for (const pane of target.panes) {
      const row = this.store.database.get(
        'SELECT agent FROM provisioned_panes WHERE pane=? AND closed_at IS NULL', pane) as
        { agent?: string } | undefined;
      if (!row?.agent || (this.endAgents && !this.endAgents.includes(row.agent))) continue;
      if (this.operatorAgents.has(row.agent)) {
        this.store.releaseAgent({ agentId: row.agent, reason: 'operator recovery during retirement' });
        continue;
      }
      const live = this.store.database.get(
        'SELECT id,session FROM attempts WHERE agent=? AND ended_at IS NULL', row.agent) as
        { id?: string; session?: string } | undefined;
      if (live?.id && live.session) this.store.release(
        { agentId: row.agent, attemptId: String(live.id), sessionId: String(live.session) });
    }
    this.afterEffect?.();
  }
}
class PartialFailureTerminator implements SessionTerminator {
  store: any;
  calls = 0;
  close(target: CloseTarget) {
    assert.equal(Boolean(this.store.database.db.isTransaction), false,
      'external close must run outside the write transaction');
    this.calls += 1;
    const pane = target.panes[0];
    const row = this.store.database.get(
      'SELECT agent FROM provisioned_panes WHERE pane=? AND closed_at IS NULL', pane) as
      { agent?: string } | undefined;
    const live = row?.agent ? this.store.database.get(
      'SELECT id,session FROM attempts WHERE agent=? AND ended_at IS NULL', row.agent) as
      { id?: string; session?: string } | undefined : undefined;
    if (row?.agent && live?.id && live.session) this.store.release(
      { agentId: row.agent, attemptId: String(live.id), sessionId: String(live.session) });
    throw new LaunchError('permission denied closing a later pane', false);
  }
}

const bindRoster4 = (store: any) => {
  for (const agent of ['lead1', 'worker1', 'worker2', 'worker3'])
    store.bind(agent, agent === 'lead1' ? 'lead' : 'worker');
};
const retiredHistory = (store: any, team: string) => store.database.get(
  "SELECT detail FROM teams_history WHERE team=? AND event='retired'", team);
const retireReceipts = (store: any, requestId: string) => Number(store.database.get(
  "SELECT COUNT(*) AS n FROM org_operations WHERE actor='human' AND request_id=?", requestId)!.n);

test('a close that ends every member attempt records the retirement and audits the decision plan', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new AttemptEndingTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  terminator.store = store;
  const created = OrgMutationEnvelopeSchema.parse(store.execute(owner, createTeam('create-race-all', roster4))).result;
  const team = created.team!.id;
  bindRoster4(store);
  store.execute(owner, { op: 'team.drain', requestId: 'drain-race-all', team });
  const retired = OrgMutationEnvelopeSchema.parse(store.execute(owner,
    { op: 'team.retire', requestId: 'retire-race-all', team })).result;
  assert.equal(retired.team!.state, 'retired');
  assert.ok(rows(store, team).every((row: any) => row.closedAt !== null));
  for (const agent of ['lead1', 'worker1', 'worker2', 'worker3'])
    assert.notEqual(attempt(store, agent).ended_at, null, agent + ' ended by the close');
  const audit = coordinatorRows(store, team);
  assert.equal(audit.length, 4, 'every planned attempt is audited');
  assert.ok(audit.every((row: any) => /already ended during coordinator retirement/.test(String(row.reason))));
  assert.match(String(retiredHistory(store, team)!.detail),
    /coordinator ended 0 member attempt\(s\); 4 already ended during retirement/);
  const calls = terminator.calls.length;
  OrgMutationEnvelopeSchema.parse(store.execute(owner,
    { op: 'team.retire', requestId: 'retire-race-all', team }));
  assert.equal(terminator.calls.length, calls, 'exact replay never re-closes');
  assert.equal(coordinatorRows(store, team).length, 4, 'exact replay never duplicates the audit');
});

test('a close that ends three attempts and leaves one audits both causes honestly', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new AttemptEndingTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  terminator.store = store;
  terminator.endAgents = ['worker1', 'worker2', 'worker3'];
  const created = OrgMutationEnvelopeSchema.parse(store.execute(owner, createTeam('create-race-mixed', roster4))).result;
  const team = created.team!.id;
  bindRoster4(store);
  store.execute(owner, { op: 'team.drain', requestId: 'drain-race-mixed', team });
  store.execute(owner, { op: 'team.retire', requestId: 'retire-race-mixed', team });
  const audit = coordinatorRows(store, team);
  assert.equal(audit.length, 4);
  assert.equal(audit.find((row: any) => row.agent === 'lead1').reason, 'coordinator team retirement');
  assert.equal(audit.filter((row: any) => /already ended/.test(String(row.reason))).length, 3);
  assert.notEqual(attempt(store, 'lead1').ended_at, null);
  assert.match(String(retiredHistory(store, team)!.detail),
    /coordinator ended 1 member attempt\(s\); 3 already ended during retirement/);
});

test('a target pane appearing during the close refuses the record and leaves no false closure', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new AttemptEndingTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  terminator.store = store;
  const created = OrgMutationEnvelopeSchema.parse(store.execute(owner, createTeam('create-race-pane', roster4))).result;
  const team = created.team!.id;
  bindRoster4(store);
  terminator.afterEffect = () => {
    store.database.run('INSERT INTO provisioned_panes(team,agent,pane,tab,created_at) VALUES(?,?,?,?,?)',
      team, 'lead1', 'w9:pForeign', 'w9:tForeign', Date.now());
  };
  store.execute(owner, { op: 'team.drain', requestId: 'drain-race-pane', team });
  assert.throws(() => store.execute(owner,
    { op: 'team.retire', requestId: 'retire-race-pane', team }), { code: 'CONFLICT' });
  assert.equal(String(store.database.get('SELECT state FROM teams WHERE id=?', team)!.state), 'draining');
  assert.ok(rows(store, team).every((row: any) => row.closedAt === null));
  assert.equal(coordinatorRows(store, team).length, 0);
  assert.equal(retiredHistory(store, team), undefined);
  assert.equal(retireReceipts(store, 'retire-race-pane'), 0);
});

test('a rebound live attempt during the close refuses the record and audits nothing', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new AttemptEndingTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  terminator.store = store;
  const created = OrgMutationEnvelopeSchema.parse(store.execute(owner, createTeam('create-race-rebound', roster4))).result;
  const team = created.team!.id;
  bindRoster4(store);
  terminator.afterEffect = () => {
    store.database.run('INSERT INTO attempts(id,agent,session,started_at) VALUES(?,?,?,?)',
      'rebound-attempt', 'lead1', 'rebound-session', Date.now());
  };
  store.execute(owner, { op: 'team.drain', requestId: 'drain-race-rebound', team });
  assert.throws(() => store.execute(owner,
    { op: 'team.retire', requestId: 'retire-race-rebound', team }), { code: 'CONFLICT' });
  assert.equal(String(store.database.get('SELECT state FROM teams WHERE id=?', team)!.state), 'draining');
  assert.equal(attempt(store, 'lead1').id, 'rebound-attempt');
  assert.ok(rows(store, team).every((row: any) => row.closedAt === null));
  assert.equal(coordinatorRows(store, team).length, 0);
  assert.equal(retiredHistory(store, team), undefined);
});

test('a pane also open for another team refuses before closing anything', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new FakeTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  const first = OrgMutationEnvelopeSchema.parse(store.execute(owner, createTeam('create-shared-a', roster))).result;
  const other = OrgMutationEnvelopeSchema.parse(store.execute(owner, createTeam('create-shared-b', second))).result;
  const shared = rows(store, first.team!.id)[0].pane;
  store.database.run('INSERT INTO provisioned_panes(team,agent,pane,tab,created_at) VALUES(?,?,?,?,?)',
    other.team!.id, 'lead2', shared, 'w9:tForeign', Date.now());
  store.execute(owner, { op: 'team.drain', requestId: 'drain-shared-a', team: first.team!.id });
  store.execute(owner, { op: 'team.drain', requestId: 'drain-shared-b', team: other.team!.id });
  assert.throws(() => store.execute(owner,
    { op: 'team.retire', requestId: 'retire-shared-a', team: first.team!.id }), { code: 'CONFLICT' });
  assert.equal(terminator.calls.length, 0, 'nothing is closed for a shared pane');
  assert.equal(String(store.database.get('SELECT state FROM teams WHERE id=?', first.team!.id)!.state), 'draining');
  assert.ok(rows(store, first.team!.id).every((row: any) => row.closedAt === null));
  const foreign = store.database.get(
    'SELECT closed_at FROM provisioned_panes WHERE team=? AND pane=?', other.team!.id, shared);
  assert.equal(foreign!.closed_at, null);
  assert.equal(coordinatorRows(store, first.team!.id).length, 0);
});

test('a partial external close fails closed and records nothing', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new PartialFailureTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  terminator.store = store;
  const created = OrgMutationEnvelopeSchema.parse(store.execute(owner, createTeam('create-race-partial', roster4))).result;
  const team = created.team!.id;
  bindRoster4(store);
  store.execute(owner, { op: 'team.drain', requestId: 'drain-race-partial', team });
  assert.throws(() => store.execute(owner,
    { op: 'team.retire', requestId: 'retire-race-partial', team }), { code: 'STORAGE_UNAVAILABLE' });
  assert.equal(terminator.calls, 1);
  assert.equal(String(store.database.get('SELECT state FROM teams WHERE id=?', team)!.state), 'draining');
  assert.ok(rows(store, team).every((row: any) => row.closedAt === null));
  assert.equal(coordinatorRows(store, team).length, 0);
  assert.equal(retiredHistory(store, team), undefined);
  assert.equal(retireReceipts(store, 'retire-race-partial'), 0);
});

test('an operator release observed during the close is attributed honestly', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new AttemptEndingTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  terminator.store = store;
  terminator.operatorAgents.add('worker2');
  const created = OrgMutationEnvelopeSchema.parse(store.execute(owner, createTeam('create-race-operator', roster4))).result;
  const team = created.team!.id;
  bindRoster4(store);
  store.execute(owner, { op: 'team.drain', requestId: 'drain-race-operator', team });
  store.execute(owner, { op: 'team.retire', requestId: 'retire-race-operator', team });
  const audit = coordinatorRows(store, team);
  assert.equal(audit.length, 4);
  const operator = audit.filter((row: any) => /operator release observed/.test(String(row.reason)));
  assert.equal(operator.length, 1);
  assert.equal(operator[0].agent, 'worker2');
  assert.equal(Number(store.database.get('SELECT COUNT(*) AS n FROM releases')!.n), 1);
});

test('a live member without a provisioned pane does not block retirement and is reported', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new FakeTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  const created = OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.compose',
    requestId: 'create-w15', template: 'pipeline', size: roster.length, reason: 'W15 probe', launch: false })).result;
  const team = created.team!.id;
  assert.equal(panes.calls.length, 0);
  store.bind('lead1', 'lead');
  store.execute(owner, { op: 'team.drain', requestId: 'drain-w15', team });
  store.execute(owner, { op: 'team.retire', requestId: 'retire-w15', team });
  assert.equal(String(store.database.get('SELECT state FROM teams WHERE id=?', team)!.state), 'retired');
  assert.equal(terminator.calls.length, 0, 'only provisioned panes are coordinator-terminated');
  assert.equal(attempt(store, 'lead1').ended_at, null, 'the coordinator never ends a non-provisioned attempt');
  assert.match(String(retiredHistory(store, team)!.detail),
    /non-provisioned live attempt\(s\) left running: lead1/);
  assert.equal(coordinatorRows(store, team).length, 0);
});
