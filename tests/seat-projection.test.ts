import test from 'node:test';
import assert from 'node:assert/strict';
import { OrgMutationEnvelopeSchema } from '../src/types/protocol.ts';
import { fixture } from './helpers.ts';
import { seatAgents } from '../src/storage/seats.ts';
import type { Launcher, LaunchInput, PaneProvider, SessionTerminator } from '../src/types/org.ts';

class Panes implements PaneProvider {
  calls = 0;
  provide() { this.calls += 1; return { pane: 'w9:p' + (70 + this.calls), tab: 'w9:t' + (70 + this.calls) }; }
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
        bounds: { minMembers: 1, maxMembers: 2, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'idle' },
      },
    },
    taskKinds: { implement: { template: 'pipeline' } },
    caps: { maxTeams: 6, maxMembersPerTeam: 2, maxActiveAssignments: 4, maxTeamsPerOwner: 6,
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
const compose = (requestId: string, size: number, launch = true) => ({
  op: 'team.compose' as const, requestId, template: 'pipeline', size, reason: 'seat probe', launch });

test('uncertain launches and unbound launches hold seats exactly once', t => {
  const f = orgFixture(t);
  f.limits.maxActiveAttempts = 2; f.limits.reservedAttempts = 1; f.save();
  const store = f.open(new Launch(), new Panes(), new Terminator()), owner = store.bind('human', 'owner');
  OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('projection', 2)));
  store.database.run("UPDATE launches SET state='uncertain' WHERE state IN ('launched','launching','requested')");
  // The owner's live attempt, plus one seat each for the two now-uncertain launches.
  assert.equal(seatAgents(store.database).size, 3);
  store.database.run('UPDATE attempts SET ended_at=? WHERE ended_at IS NULL', Date.now());
  assert.equal(seatAgents(store.database).size, 2);
  store.database.run("UPDATE launches SET state='launched' WHERE state='uncertain'");
  assert.equal(seatAgents(store.database).size, 2);
  store.close();
});

test('a launched row that has not bound holds the last seat against another bind', t => {
  const f = orgFixture(t);
  f.limits.maxActiveAttempts = 1; f.limits.reservedAttempts = 1; f.save();
  const store = f.open(new Launch(), new Panes(), new Terminator()), owner = store.bind('human', 'owner');
  OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('bind-seat', 1)));
  store.database.run('UPDATE attempts SET ended_at=? WHERE ended_at IS NULL', Date.now());
  // lead1's launch is 'launched' with no attempt: its seat is held until it binds.
  assert.throws(() => store.bind('worker1', 'worker-bind'), { code: 'LIMIT', message: /Active-attempt limit/ });
  store.close();
});

test('an agent with a live attempt cannot be scaled into another team', t => {
  const f = orgFixture(t);
  const store = f.open(new Launch(), new Panes(), new Terminator()), owner = store.bind('human', 'owner');
  OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('scale-in-a', 2)));
  store.bind('worker1', 'worker-a');
  const second = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('scale-in-b', 1, false))).result.team!;
  assert.throws(() => store.execute(owner, { op: 'team.scale', requestId: 'scale-in-live',
    team: second.id, add: { agent: 'worker1', role: 'worker' }, reason: 'occupied seat' }),
  { code: 'CONFLICT', message: /live attempt/ });
  store.close();
});
test('a bound-then-finished launch releases its seat', t => {
  const f = orgFixture(t);
  f.limits.maxActiveAttempts = 2; f.limits.reservedAttempts = 0; f.save();
  const store = f.open(new Launch(), new Panes(), new Terminator()), owner = store.bind('human', 'owner');
  OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('seat-release', 1)));
  store.bind('lead1', 'lead-a');
  // Owner + lead1 fill the ceiling, so another agent cannot bind yet.
  assert.throws(() => store.bind('worker1', 'worker-a'), { code: 'LIMIT', message: /Active-attempt limit/ });
  // Once lead1's attempt ends its launched row must stop holding a seat.
  store.database.run('UPDATE attempts SET ended_at=? WHERE agent=? AND ended_at IS NULL', Date.now(), 'lead1');
  store.bind('worker1', 'worker-b');
  store.close();
});

test('scaling a member in with launch spends a seat and is preflighted', t => {
  const f = orgFixture(t);
  f.limits.maxActiveAttempts = 1; f.limits.reservedAttempts = 1; f.save();
  const store = f.open(new Launch(), new Panes(), new Terminator()), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('scale-launch', 1))).result.team!;
  assert.throws(() => store.execute(owner, { op: 'team.scale', requestId: 'grow-launch',
    team: team.id, add: { agent: 'worker1', role: 'worker' }, reason: 'grow', launch: true }),
  { code: 'LIMIT', message: /Active-attempt limit/ });
  assert.equal(store.database.get('SELECT id FROM launches WHERE agent=?', 'worker1'), undefined);
  store.close();
});
