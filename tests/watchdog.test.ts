import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { WatchdogPump, watchdogContent } from '../src/watchdog.ts';
import { OrgMutationEnvelopeSchema } from '../src/types/protocol.ts';
import type { Expectation } from '../src/types/org.ts';
import { Store } from '../src/storage/store.ts';
import { fixture, pendingMembers } from './helpers.ts';

function teamsBlueprint(): any {
  return {
    version: 1,
    templates: {
        'worker-first': {
          memberSlots: [{ role: 'worker', count: 1 }, { role: 'lead', count: 1 }],
          topology: { mode: 'sequential' },
          bounds: { minMembers: 2, maxMembers: 2, maxConcurrentAssignments: 2 },
          acceptedTaskKinds: ['implement', 'sequenced'], retirePolicy: { mode: 'owner' },
        },
      pipeline: {
        memberSlots: [{ role: 'lead', count: 1 }, { role: 'worker', count: 1 }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 2, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'owner' },
      },
    },
    taskKinds: { implement: { template: 'pipeline' }, sequenced: { template: 'worker-first' } },
    caps: { maxTeams: 4, maxMembersPerTeam: 2, maxActiveAssignments: 4, maxClaimsPerAssignment: 4, meshMaxRounds: 2 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true, compose: { templates: ['pipeline', 'worker-first'] }, scale: { templates: ['pipeline', 'worker-first'], scope: 'all' }, retireOwn: 'all' },
      lead: { mayAssign: true, mayDispatch: true, compose: { templates: ['pipeline'] }, scale: { templates: ['pipeline'], scope: 'all' }, retireOwn: 'all' },
      worker: { mayAssign: false, mayDispatch: false, retireOwn: 'none' },
    },
    deadlines: { reportedMs: 10000, finalizedMs: 5000, completionSentMs: 4000, maxDeadlineMs: 60000 },
  };
}
function orgFixture(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  f.limits.maxActiveAttempts = 12;
  for (const role of ['lead', 'worker']) f.manifest.roles[role] = { sendTo: [] };
  f.manifest.agents.push(
    { id: 'lead1', role: 'lead', team: 'main' },
    { id: 'worker1', role: 'worker', team: 'main' },
    { id: 'worker2', role: 'worker', team: 'main' },
  );
  f.setTeams(teamsBlueprint());
  return f;
}

type ProfileDeadlines = { reportedMs: number; finalizedMs: number; completionSentMs: number; maxDeadlineMs: number };
function profileDocument(deadlines: ProfileDeadlines) {
  return {
    format: 1,
    humanFacingRole: 'lead',
    roles: { lead: { sendTo: [] }, worker: { sendTo: [] } },
    teamIds: ['main'],
    agents: [
      { id: 'lead1', role: 'lead', team: 'main' },
      { id: 'worker1', role: 'worker', team: 'main' },
        { id: 'worker2', role: 'worker', team: 'main' },
    ],
    connection: { serversEnv: 'MANIFOLD_TEST_NATS', auth: { mode: 'none' } },
    teams: {
      templates: {
        'worker-first': {
          memberSlots: [{ role: 'worker', count: 1 }, { role: 'lead', count: 1 }],
          topology: { mode: 'sequential' },
          bounds: { minMembers: 2, maxMembers: 2, maxConcurrentAssignments: 2 },
          acceptedTaskKinds: ['implement', 'sequenced'], retirePolicy: { mode: 'owner' },
        },
        pipeline: {
          memberSlots: [{ role: 'lead', count: 1 }, { role: 'worker', count: 1 }],
          topology: { mode: 'sequential' },
          bounds: { minMembers: 2, maxMembers: 2, maxConcurrentAssignments: 2 },
          acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'owner' },
        },
      },
      taskKinds: { implement: { template: 'pipeline' }, sequenced: { template: 'worker-first' } },
      caps: { maxTeams: 4, maxMembersPerTeam: 2, maxActiveAssignments: 4, maxClaimsPerAssignment: 4, meshMaxRounds: 2 },
      permissions: {
        lead: { mayAssign: true, mayDispatch: true, compose: { templates: ['pipeline', 'worker-first'] }, scale: { templates: ['pipeline', 'worker-first'], scope: 'all' }, retireOwn: 'all' },
        worker: {},
      },
      deadlines,
    },
  };
}
function profileFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'manifold-watchdog-profile-')));
  const stores: Store[] = [];
  const clone = join(root, '.pi/manifold/profiles/local.json');
  mkdirSync(dirname(clone), { recursive: true });
  const writeProfile = (deadlines: ProfileDeadlines) =>
    writeFileSync(clone, JSON.stringify(profileDocument(deadlines)));
  writeProfile({ reportedMs: 10000, finalizedMs: 5000, completionSentMs: 4000, maxDeadlineMs: 60000 });
  writeFileSync(join(root, '.pi/manifold/project.json'), JSON.stringify({
    format: 1, projectId: 'watchdog_profile', active: 'local', limits: { maxActiveAttempts: 8, reservedAttempts: 1 },
    profiles: { local: { mode: 'clone' } },
  }));
  t.after(() => { for (const store of stores) store.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, writeProfile, open: () => { const store = new Store(root); stores.push(store); return store; } };
}
const members = [{ agent: 'lead1', role: 'lead' }, { agent: 'worker1', role: 'worker' }];
type Opened = ReturnType<ReturnType<typeof orgFixture>['open']>;
type Binding = ReturnType<Opened['bind']>;
function team(store: Opened, owner: Binding, roster = members, requestId = 'team', template = 'pipeline') {
  return OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.compose', requestId, template, size: roster.length,
    reason: 'watchdog probe', launch: false,
  })).result.team!;
}
function task(store: Opened, owner: Binding, requestId: string, kind = 'implement') {
  return OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'task.create', requestId, feature: 'f-' + requestId, kind, body: 'work',
  })).result.task!;
}
function assign(store: Opened, owner: Binding, teamId: string, taskId: string, requestId = 'assign',
  assignee?: string, deadlineMs?: number) {
  pendingMembers(store, teamId);
  return OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'assign', requestId, task: taskId, team: teamId, assignee, goal: 'probe', acceptance: 'evidence',
    ...(deadlineMs === undefined ? {} : { deadlineMs }),
  })).result.assignment!;
}
function noticePump(store: Opened, binding: Binding, now: () => number) {
  const notices: Expectation[][] = [];
  const pump = new WatchdogPump({ watch: time => store.watchdog(binding, time) },
    events => notices.push(events), { clock: now });
  return { pump, notices };
}
function expectation(store: Opened, assignment: string, phase: string) {
  return store.database.get('SELECT * FROM expectations WHERE assignment=? AND awaited_phase=?', assignment, phase) as
    { id: string; owner: string; awaited_phase: string; deadline: number; state: string; created_at: number; resolved_at: number | null };
}

test('fulfillment wakes the owner once', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner'), lead = store.bind('lead1', 'lead');
  const teamValue = team(store, owner), work = task(store, owner, 'task');
  const assignment = assign(store, owner, teamValue.id, work.id);
  store.execute(lead, { op: 'report', requestId: 'report', assignment: assignment.id, evidence: 'done' });
  let now = Date.now();
  const { pump, notices } = noticePump(store, owner, () => now);
  pump.tick();
  assert.equal(notices.length, 1);
  assert.equal(notices[0].length, 1);
  assert.equal(notices[0][0].awaitedPhase, 'reported');
  assert.equal(notices[0][0].state, 'fulfilled');
  pump.tick();
  assert.equal(notices.length, 1);
  assert.equal(expectation(store, assignment.id, 'reported').state, 'fulfilled');
  assert.notEqual(expectation(store, assignment.id, 'reported').resolved_at, null);
});

test('overdue escalates once with the override deadline and never mutates assignment state', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const teamValue = team(store, owner), work = task(store, owner, 'task');
  const assignment = assign(store, owner, teamValue.id, work.id, 'assign', undefined, 2500);
  const row = expectation(store, assignment.id, 'reported');
  assert.equal(row.deadline - row.created_at, 2500);
  const claims = store.database.get('SELECT COUNT(*) AS n FROM claims WHERE assignment=? AND released_at IS NULL', assignment.id)!.n;
  let now = row.deadline + 1;
  const { pump, notices } = noticePump(store, owner, () => now);
  pump.tick();
  assert.equal(notices.length, 1);
  assert.equal(notices[0][0].state, 'escalated');
  pump.tick();
  assert.equal(notices.length, 1);
  assert.equal(expectation(store, assignment.id, 'reported').state, 'escalated');
  assert.equal(store.database.get('SELECT state FROM assignments WHERE id=?', assignment.id)!.state, 'assigned');
  assert.equal(store.database.get('SELECT state FROM tasks WHERE id=?', work.id)!.state, 'assigned');
  assert.equal(store.database.get('SELECT COUNT(*) AS n FROM claims WHERE assignment=? AND released_at IS NULL', assignment.id)!.n, claims);
});

test('every phase transition fulfills the previous expectation and creates the next', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner'), lead = store.bind('lead1', 'lead');
  const teamValue = team(store, owner), work = task(store, owner, 'task');
  const assignment = assign(store, owner, teamValue.id, work.id);
  assert.equal(expectation(store, assignment.id, 'reported').deadline - expectation(store, assignment.id, 'reported').created_at, 10000);
  store.execute(lead, { op: 'report', requestId: 'report', assignment: assignment.id, evidence: 'done' });
  assert.equal(expectation(store, assignment.id, 'reported').state, 'fulfilled');
  assert.equal(expectation(store, assignment.id, 'finalized').state, 'waiting');
  store.execute(owner, { op: 'finalize', requestId: 'finalize', assignment: assignment.id, decision: 'accept' });
  assert.equal(expectation(store, assignment.id, 'finalized').state, 'fulfilled');
  assert.equal(expectation(store, assignment.id, 'completion_sent').state, 'waiting');
  store.execute(lead, { op: 'complete', requestId: 'complete', assignment: assignment.id, evidence: 'ack' });
  assert.equal(expectation(store, assignment.id, 'completion_sent').state, 'fulfilled');
  assert.equal(expectation(store, assignment.id, 'completed').state, 'waiting');
  store.execute(owner, { op: 'finalize', requestId: 'close', assignment: assignment.id, decision: 'accept' });
  assert.equal(expectation(store, assignment.id, 'completed').state, 'fulfilled');
  assert.equal(store.database.get("SELECT COUNT(*) AS n FROM expectations WHERE assignment=? AND state!='fulfilled'", assignment.id)!.n, 0);
});

test('no role gate is needed for a non-owner expectation owner', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner'), lead = store.bind('lead1', 'lead');
  const teamValue = team(store, owner), work = task(store, owner, 'task');
  const assignment = assign(store, owner, teamValue.id, work.id);
  store.execute(lead, { op: 'report', requestId: 'report', assignment: assignment.id, evidence: 'done' });
  const row = expectation(store, assignment.id, 'finalized');
  assert.equal(row.owner, 'lead1');
  let now = row.deadline + 1;
  const { pump, notices } = noticePump(store, lead, () => now);
  pump.tick();
  assert.equal(notices.length, 1);
  assert.equal(notices[0][0].awaitedPhase, 'finalized');
  assert.equal(notices[0][0].state, 'escalated');
});

test('multiple fulfilled expectations coalesce into one notice', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const lead = store.bind('lead1', 'lead');
  const firstTeam = team(store, owner), secondTeam = team(store, owner,
    [{ agent: 'worker2', role: 'worker' }, { agent: 'lead1', role: 'lead' }], 'team-two', 'worker-first');
  const first = task(store, owner, 'first'), second = task(store, owner, 'second', 'sequenced');
  const one = assign(store, owner, firstTeam.id, first.id, 'assign-one', 'lead1');
  const secondAgent = secondTeam.members.find(member => member.role === 'worker')!.agent;
  const two = assign(store, owner, secondTeam.id, second.id, 'assign-two', secondAgent);
  const workerTwo = store.bind(secondAgent, 'worker-two');
  store.execute(lead, { op: 'report', requestId: 'report-one', assignment: one.id, evidence: 'one' });
  store.execute(workerTwo, { op: 'report', requestId: 'report-two', assignment: two.id, evidence: 'two' });
  let now = Date.now();
  const { pump, notices } = noticePump(store, owner, () => now);
  pump.tick();
  assert.equal(notices.length, 1);
  assert.equal(notices[0].length, 2);
  assert.ok(notices[0].every(event => event.state === 'fulfilled' && event.awaitedPhase === 'reported'));
  pump.tick();
  assert.equal(notices.length, 1);
});

test('a closing failure fulfills open expectations without watchdog authority', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner'), lead = store.bind('lead1', 'lead');
  const teamValue = team(store, owner), work = task(store, owner, 'task');
  const assignment = assign(store, owner, teamValue.id, work.id);
  store.execute(lead, { op: 'report', requestId: 'report', assignment: assignment.id, evidence: 'done' });
  store.execute(owner, { op: 'fail', requestId: 'fail', assignment: assignment.id, reason: 'cancelled', outcome: 'cancelled' });
  assert.equal(store.database.get("SELECT COUNT(*) AS n FROM expectations WHERE assignment=? AND state!='fulfilled'", assignment.id)!.n, 0);
  assert.equal(store.database.get('SELECT state FROM assignments WHERE id=?', assignment.id)!.state, 'cancelled');
  assert.deepEqual(store.watchdog(owner, Date.now()), []);
  assert.deepEqual(store.watchdog(lead, Date.now()), []);
});

test('late watchdog delivery suppresses superseded phases and carries exact model-visible IDs', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner'), lead = store.bind('lead1', 'lead');
  const a = assign(store, owner, team(store, owner).id, task(store, owner, 'task').id);
  store.execute(lead, { op: 'report', requestId: 'report', assignment: a.id, evidence: 'done' });
  let idle = false;
  const notices: Expectation[][] = [];
  const pump = new WatchdogPump({ watch: now => store.watchdog(owner, now) }, events => notices.push(events), { isIdle: () => idle });
  pump.tick(); assert.equal(notices.length, 0);
  store.execute(owner, { op: 'finalize', requestId: 'finalize', assignment: a.id, decision: 'accept' });
  idle = true; pump.tick(); assert.equal(notices.length, 0, 'reported notice is obsolete after finalized');
  store.execute(lead, { op: 'complete', requestId: 'complete', assignment: a.id, evidence: 'ack' });
  pump.tick(); assert.equal(notices.length, 1); assert.equal(notices[0][0].awaitedPhase, 'completion_sent');
  const content = watchdogContent(notices[0]);
  assert.ok(content.includes(a.id)); assert.match(content, /org.assignments/); assert.match(content, /nextAction=none/);
  store.execute(owner, { op: 'finalize', requestId: 'close', assignment: a.id, decision: 'accept' });
  assert.deepEqual(store.watchdog(owner, Date.now()), []);
  assert.deepEqual(store.watchdog(lead, Date.now()).map(e => e.awaitedPhase), ['completed']);
  pump.tick(); assert.equal(notices.length, 1);
});

test('watchdog busy deferral preserves cancellation and coalesces only current facts', () => {
  let idle = false;
  const event: Expectation = { id: 'one', owner: 'lead', assignment: 'exact-id', awaitedPhase: 'reported',
    deadline: 100, state: 'fulfilled', createdAt: 0, resolvedAt: 1 };
  const notices: Expectation[][] = [];
  const pump = new WatchdogPump({ watch: () => [event] }, events => notices.push(events), { isIdle: () => idle });
  pump.tick(); pump.pause(); idle = true; pump.tick(); assert.equal(notices.length, 0);
  pump.resume(); assert.equal(notices.length, 1); pump.tick(); assert.equal(notices.length, 1);
});

test('a clone edit is refused by Store/Org but watchdog still uses the stored deadline', t => {
  const f = profileFixture(t);
  const store = f.open();
  const owner = store.bind('lead1', 'profile-owner');
  const teamValue = team(store, owner);
  const work = task(store, owner, 'profile-task');
  const assignment = assign(store, owner, teamValue.id, work.id);
  const row = expectation(store, assignment.id, 'reported');
  assert.equal(row.deadline - row.created_at, 10000);
  const assignmentBefore = store.database.get('SELECT state FROM assignments WHERE id=?', assignment.id);
  const claimsBefore = Number(store.database.get('SELECT COUNT(*) AS n FROM claims WHERE assignment=? AND released_at IS NULL', assignment.id)!.n);

  f.writeProfile({ reportedMs: 20000, finalizedMs: 5000, completionSentMs: 4000, maxDeadlineMs: 60000 });
  assert.throws(() => store.execute(owner, { op: 'org.status' }), { code: 'STALE_POLICY' });
  const events = store.watchdog(owner, row.deadline + 1);
  assert.equal(events.length, 1);
  assert.equal(events[0].id, row.id);
  assert.equal(events[0].awaitedPhase, 'reported');
  assert.equal(events[0].state, 'escalated');
  assert.equal(events[0].deadline, row.deadline);
  assert.deepEqual(store.database.get('SELECT state FROM assignments WHERE id=?', assignment.id), assignmentBefore);
  assert.equal(Number(store.database.get('SELECT COUNT(*) AS n FROM claims WHERE assignment=? AND released_at IS NULL', assignment.id)!.n), claimsBefore);
});
