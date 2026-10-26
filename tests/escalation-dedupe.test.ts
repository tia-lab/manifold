import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WatchdogPump } from '../src/watchdog.ts';
import type { WatchdogBatch } from '../src/watchdog.ts';
import { OrgMutationEnvelopeSchema } from '../src/types/protocol.ts';
import type { Expectation } from '../src/types/org.ts';
import { fixture } from './helpers.ts';

function teamsBlueprint(): any {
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
    deadlines: { reportedMs: 10000, finalizedMs: 5000, completionSentMs: 4000, maxDeadlineMs: 60000 },
  };
}
function orgFixture(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  f.manifest.maxActiveAttempts = 12;
  for (const role of ['lead', 'worker']) f.manifest.roles[role] = { sendTo: [] };
  f.manifest.agents.push(
    { id: 'lead1', role: 'lead', team: 'main' },
    { id: 'worker1', role: 'worker', team: 'main' },
    { id: 'lead2', role: 'lead', team: 'main' },
    { id: 'worker2', role: 'worker', team: 'main' },
  );
  f.manifest.teams = true; f.save();
  writeFileSync(join(f.root, '.pi/manifold/teams.json'), JSON.stringify(teamsBlueprint()));
  return f;
}
const members = [{ agent: 'lead1', role: 'lead' }, { agent: 'worker1', role: 'worker' }];
type Opened = ReturnType<ReturnType<typeof orgFixture>['open']>;
type Binding = ReturnType<Opened['bind']>;
function team(store: Opened, owner: Binding, roster = members, requestId = 'team') {
  return OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.create', requestId, template: 'pipeline', members: roster, reason: 'dedupe probe',
  })).result.team!;
}
function task(store: Opened, owner: Binding, requestId: string) {
  return OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'task.create', requestId, feature: 'f-' + requestId, kind: 'implement', body: 'work',
  })).result.task!;
}
function assign(store: Opened, owner: Binding, teamId: string, taskId: string, requestId: string,
  assignee: string, deadlineMs: number) {
  return OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'assign', requestId, task: taskId, team: teamId, assignee, goal: 'probe', acceptance: 'evidence', deadlineMs,
  })).result.assignment!;
}
function deadline(store: Opened, assignment: string) {
  return Number(store.database.get("SELECT deadline FROM expectations WHERE assignment=? AND awaited_phase='reported'", assignment)!.deadline);
}
function pump(store: Opened, owner: Binding, clock: () => number, notices: Expectation[][]) {
  return new WatchdogPump({ watch: now => store.watchdog(owner, now) }, events => notices.push(events), { clock });
}

test('a reload does not re-announce an already-announced escalation', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const team1 = team(store, owner);
  const a1 = assign(store, owner, team1.id, task(store, owner, 'task-1').id, 'assign-1', 'lead1', 1000);
  const a2 = assign(store, owner, team1.id, task(store, owner, 'task-2').id, 'assign-2', 'worker1', 1000);
  let now = Math.max(deadline(store, a1.id), deadline(store, a2.id)) + 1;
  const first: Expectation[][] = [];
  const original = pump(store, owner, () => now, first);
  original.tick();
  assert.equal(first.length, 1);
  assert.equal(first[0].length, 2, 'coalesced escalations');
  assert.ok(first[0].every(event => event.state === 'escalated'));
  assert.equal(Number(store.database.get("SELECT COUNT(*) AS n FROM expectations WHERE assignment IN (?,?) AND resolved_at IS NOT NULL", a1.id, a2.id)!.n), 2);
  original.tick();
  assert.equal(first.length, 1, 'no repeat in the same session');

  const afterReload: Expectation[][] = [];
  const reloaded = pump(store, owner, () => now, afterReload);
  reloaded.tick(); reloaded.tick();
  assert.equal(afterReload.length, 0, 'surfaced escalations stay quiet after reload');

  const team2 = team(store, owner, [{ agent: 'lead2', role: 'lead' }, { agent: 'worker2', role: 'worker' }], 'team-2');
  const a3 = assign(store, owner, team2.id, task(store, owner, 'task-3').id, 'assign-3', 'lead2', 2000);
  now = deadline(store, a3.id) + 1;
  reloaded.tick();
  assert.equal(afterReload.length, 1);
  assert.equal(afterReload[0].length, 1);
  assert.equal(afterReload[0][0].assignment, a3.id);
  reloaded.tick();
  assert.equal(afterReload.length, 1, 'new escalation announces once');

  const third: Expectation[][] = [];
  const fresh = pump(store, owner, () => now, third);
  fresh.tick();
  assert.equal(third.length, 0, 'all surfaced escalations remain quiet after another reload');
});

test('a failed escalation acknowledge is retried without a duplicate and stays quiet after reload', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const team1 = team(store, owner);
  const a1 = assign(store, owner, team1.id, task(store, owner, 'task-ack').id, 'assign-ack', 'lead1', 1000);
  let now = deadline(store, a1.id) + 1;
  let failAck = true;
  const first: Expectation[][] = [];
  const pump = new WatchdogPump({ watch: time => {
    const batch = store.watchdog(owner, time) as WatchdogBatch;
    if (failAck && batch.acknowledge) {
      const original = batch.acknowledge;
      const wrapped: WatchdogBatch = [...batch];
      wrapped.acknowledge = () => {
        if (failAck) { failAck = false; throw new Error('ack write failed'); }
        original();
      };
      return wrapped;
    }
    return batch;
  }}, events => first.push(events), { clock: () => now, diagnostic: () => {} });
  pump.tick();
  assert.equal(first.length, 1);
  assert.equal(pump.state.pendingAcks, 1);
  assert.equal(Number(store.database.get(
    "SELECT COUNT(*) AS n FROM expectations WHERE assignment=? AND state='escalated' AND resolved_at IS NULL", a1.id)!.n), 1);
  now += 1000;
  pump.tick();
  assert.equal(first.length, 1, 'ack retry must not duplicate the notice');
  assert.equal(pump.state.pendingAcks, 0);
  assert.equal(Number(store.database.get(
    "SELECT COUNT(*) AS n FROM expectations WHERE assignment=? AND state='escalated' AND resolved_at IS NULL", a1.id)!.n), 0);
  const afterReload: Expectation[][] = [];
  new WatchdogPump({ watch: time => store.watchdog(owner, time) }, events => afterReload.push(events),
    { clock: () => now }).tick();
  assert.equal(afterReload.length, 0);
});

test('an announced fulfilled fact stays quiet after a reload', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner'), lead = store.bind('lead1', 'lead');
  const team1 = team(store, owner);
  const a1 = assign(store, owner, team1.id, task(store, owner, 'task-fulfilled').id, 'assign-fulfilled', 'lead1', 10000);
  store.execute(lead, { op: 'report', requestId: 'report-fulfilled', assignment: a1.id, evidence: 'done' });
  const now = Date.now();
  const first: Expectation[][] = [];
  new WatchdogPump({ watch: time => store.watchdog(owner, time) }, events => first.push(events),
    { clock: () => now }).tick();
  assert.equal(first.length, 1);
  assert.ok(first[0].every(event => event.state === 'fulfilled'));
  assert.notEqual(Number(store.database.get(
    "SELECT resolved_at FROM expectations WHERE assignment=? AND awaited_phase='reported'", a1.id)!.resolved_at), 0);
  const afterReload: Expectation[][] = [];
  new WatchdogPump({ watch: time => store.watchdog(owner, time) }, events => afterReload.push(events),
    { clock: () => now }).tick();
  assert.equal(afterReload.length, 0);
});
