import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
        bounds: { minMembers: 1, maxMembers: 2, maxConcurrentAssignments: 2 },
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
      worker: { mayAssign: false, mayDispatch: false, retireOwn: 'none' },
    },
    launchProfiles: { provisioned: { kind: 'pi', executable: 'pi', model: 'openai-codex/gpt-6.1-sol',
      cwd: root, arguments: [], timeoutMs: 30000 } },
  };
}
class FakePanes implements PaneProvider {
  calls = 0;
  provide(): { pane: string; tab: string } { this.calls += 1; return { pane: 'w9:p' + (90 + this.calls), tab: 'w9:t' + (90 + this.calls) }; }
  renameTab() { /* not exercised here */ }
}
class FakeLaunch implements Launcher {
  launch(input: LaunchInput) { return { name: input.name, pane: input.pane ?? input.profile.pane ?? '', status: 'idle' }; }
}
class FakeTerminator implements SessionTerminator {
  calls: CloseTarget[] = [];
  fail = false;
  onClose?: () => void;
  close(target: CloseTarget) {
    if (this.fail) throw new Error('simulated close failure');
    this.onClose?.();
    this.calls.push(target);
  }
}
function orgFixture(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  f.manifest.roles.lead = { sendTo: [] };
  f.manifest.agents = f.manifest.agents.filter(agent => agent.id !== 'worker');
  f.manifest.agents.push(
    { id: 'lead1', role: 'lead', team: 'main' },
    { id: 'worker1', role: 'worker', team: 'main' },
  );
  f.setTeams(teams(f.root));
  return f;
}
const compose = (requestId: string) => ({ op: 'team.compose' as const, requestId, template: 'pipeline',
  size: 2, reason: 'scale release probe', launch: true });

test('removing a member closes its pane, ends the attempt and audits the release', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new FakeTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('create'))).result.team!;
  const lead = store.bind('lead1', 'lead-session');
  assert.equal(store.database.get('SELECT closed_at FROM provisioned_panes WHERE team=? AND agent=?', team.id, 'lead1')!.closed_at, null);
  OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.scale', requestId: 'shrink',
    team: team.id, remove: 'lead1', reason: 'demand fell' }));
  store.release(lead);
  const row = store.database.get('SELECT closed_at,closed_by,close_request FROM provisioned_panes WHERE team=? AND agent=?',
    team.id, 'lead1')!;
  assert.notEqual(row.closed_at, null);
  assert.equal(row.closed_by, 'human');
  assert.equal(row.close_request, 'shrink');
  assert.notEqual(store.database.get('SELECT ended_at FROM attempts WHERE agent=? ORDER BY started_at DESC LIMIT 1', 'lead1')!.ended_at, null);
  assert.equal(Number(store.database.get('SELECT COUNT(*) AS n FROM coordinator_releases WHERE team=?', team.id)!.n), 1);
  // Only the released member's pane is closed; the remaining member keeps its pane.
  assert.equal(Number(store.database.get('SELECT COUNT(*) AS n FROM provisioned_panes WHERE team=? AND agent=? AND closed_at IS NULL', team.id, 'lead1')!.n), 0);
  assert.equal(Number(store.database.get('SELECT COUNT(*) AS n FROM provisioned_panes WHERE team=? AND closed_at IS NULL', team.id)!.n), 1);
  assert.match(String(store.database.get("SELECT detail FROM teams_history WHERE team=? AND event='scale_remove'", team.id)!.detail),
    /closed 1 pane\(s\)/);
});

test('a pane shared with another team is never closed by a member release', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new FakeTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('create'))).result.team!;
  store.release(owner);
  store.close();
  const database = new DatabaseSync(join(f.root, '.pi/manifold/state/manifold.sqlite'));
  try {
    database.prepare('INSERT INTO teams(id,template,name,topology_json,state,blueprint_digest,created_by,created_at) VALUES(?,?,?,?,?,?,?,?)')
      .run('team-other', 'pipeline', 'other', '{"mode":"sequential"}', 'active', 'digest', 'human', Date.now());
    // Share every pane so the guard cannot depend on which row a LIMIT 1 picks.
    const panes = database.prepare('SELECT pane FROM provisioned_panes WHERE team=? ORDER BY pane').all(team.id)
      .map(row => String(row.pane));
    for (const pane of panes)
      database.prepare('INSERT INTO provisioned_panes(team,agent,pane,tab,created_at) VALUES(?,?,?,?,?)')
        .run('team-other', 'ghost-' + pane, pane, 'w9:tForeign', Date.now());
  } finally { database.close(); }
  const reopened = f.open(new FakeLaunch(), panes, terminator), owner2 = reopened.bind('human', 'owner-two');
  assert.throws(() => reopened.execute(owner2, { op: 'team.scale', requestId: 'shared',
    team: team.id, remove: 'lead1', reason: 'shared pane' }), { code: 'CONFLICT', message: /also open for another team/ });
  assert.equal(terminator.calls.length, 0);
});

test('a failing close leaves the pane open and records nothing', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new FakeTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('create'))).result.team!;
  terminator.fail = true;
  assert.throws(() => store.execute(owner, { op: 'team.scale', requestId: 'fail-close',
    team: team.id, remove: 'lead1', reason: 'terminator down' }), { code: 'STORAGE_UNAVAILABLE' });
  assert.equal(terminator.calls.length, 0);
  assert.equal(store.database.get('SELECT closed_at FROM provisioned_panes WHERE team=? AND agent=?', team.id, 'lead1')!.closed_at, null);
  assert.equal(Number(store.database.get('SELECT COUNT(*) AS n FROM coordinator_releases WHERE team=?', team.id)!.n), 0);
  terminator.fail = false;
  OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.scale', requestId: 'retry-close',
    team: team.id, remove: 'lead1', reason: 'retry' }));
  assert.equal(terminator.calls.length, 1);
  assert.notEqual(store.database.get('SELECT closed_at FROM provisioned_panes WHERE team=? AND agent=?', team.id, 'lead1')!.closed_at, null);
});

test('a member release waits for a live lease and adopts an expired one', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new FakeTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('create'))).result.team!;
  const now = Date.now();
  store.database.run(
    "UPDATE provisioned_panes SET release_state='planned', release_actor='other', release_request='other-1'," +
    ' release_lease_until=? WHERE team=? AND agent=?', now + 60_000, team.id, 'lead1');
  assert.throws(() => store.execute(owner, { op: 'team.scale', requestId: 'lease-live',
    team: team.id, remove: 'lead1', reason: 'too soon' }),
  { code: 'CONFLICT', message: /release is in progress/ });
  // An expired lease may be adopted by an authorised actor.
  store.database.run(
    'UPDATE provisioned_panes SET release_lease_until=? WHERE team=? AND agent=?', now - 1_000, team.id, 'lead1');
  OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.scale', requestId: 'lease-expired',
    team: team.id, remove: 'lead1', reason: 'adopt expired lease' }));
  assert.notEqual(store.database.get('SELECT closed_at FROM provisioned_panes WHERE team=? AND agent=?', team.id, 'lead1')!.closed_at, null);
  store.close();
});

test('a second member release on the same team waits behind a live lease', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new FakeTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('create'))).result.team!;
  store.database.run(
    "UPDATE provisioned_panes SET release_state='planned', release_actor='other', release_request='other-1'," +
    ' release_lease_until=? WHERE team=? AND agent=?', Date.now() + 60_000, team.id, 'worker1');
  assert.throws(() => store.execute(owner, { op: 'team.scale', requestId: 'other-member',
    team: team.id, remove: 'lead1', reason: 'different member' }),
  { code: 'CONFLICT', message: /Another member release/ });
  assert.equal(store.database.get('SELECT left_at FROM team_members WHERE team=? AND agent=?', team.id, 'lead1')!.left_at, null);
  store.close();
});

test('a pane that appears during the close refuses the record and leaves the member in place', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new FakeTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('create'))).result.team!;
  terminator.onClose = () => store.database.run(
    "INSERT INTO provisioned_panes (team,agent,pane,tab,created_at)" +
    " SELECT team,agent,'w9:p0','w9:t0',created_at FROM provisioned_panes WHERE team=? AND agent=?",
    team.id, 'lead1');
  assert.throws(() => store.execute(owner, { op: 'team.scale', requestId: 'extra-pane',
    team: team.id, remove: 'lead1', reason: 'pane appeared' }),
  { code: 'CONFLICT', message: /candidates changed/ });
  assert.equal(store.database.get('SELECT left_at FROM team_members WHERE team=? AND agent=?', team.id, 'lead1')!.left_at, null);
  store.close();
});

test('an attempt rebound during the close refuses the record', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new FakeTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('create'))).result.team!;
  terminator.onClose = () => {
    store.database.run('UPDATE attempts SET ended_at=? WHERE agent=? AND ended_at IS NULL', Date.now(), 'lead1');
    store.database.run("INSERT INTO attempts (id,agent,session,started_at) VALUES ('rebound-1','lead1','s-rebound',?)",
      Date.now());
  };
  assert.throws(() => store.execute(owner, { op: 'team.scale', requestId: 'rebound',
    team: team.id, remove: 'lead1', reason: 'attempt rebound' }),
  { code: 'CONFLICT', message: /new live session/ });
  assert.equal(store.database.get('SELECT left_at FROM team_members WHERE team=? AND agent=?', team.id, 'lead1')!.left_at, null);
  store.close();
});
test('a release closes every open pane of the member, including a duplicate', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new FakeTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('create'))).result.team!;
  store.database.run(
    "INSERT INTO provisioned_panes (team,agent,pane,tab,created_at)" +
    " SELECT team,agent,'w9:p0','w9:t0',created_at FROM provisioned_panes WHERE team=? AND agent=?",
    team.id, 'lead1');
  OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.scale', requestId: 'duplicate',
    team: team.id, remove: 'lead1', reason: 'duplicate panes' }));
  const open = store.database.get(
    'SELECT COUNT(*) AS n FROM provisioned_panes WHERE team=? AND agent=? AND closed_at IS NULL', team.id, 'lead1') as { n: number };
  assert.equal(Number(open.n), 0);
  assert.equal(store.database.get('SELECT COUNT(*) AS n FROM provisioned_panes WHERE team=? AND agent=?', team.id, 'lead1')!.n, 2);
  assert.equal(store.database.get('SELECT left_at FROM team_members WHERE team=? AND agent=?', team.id, 'lead1')!.left_at !== null, true);
  store.close();
});

test('a retry after a lost close window discloses the planned attempt', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new FakeTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('create'))).result.team!;
  const attempt = store.bind('lead1', 'lead-a').attemptId;
  // Simulate the crash: a request planned this attempt, closed the pane and never recorded.
  store.database.run("UPDATE provisioned_panes SET release_state='planned', release_actor='other'," +
    ' release_request=?, release_attempt=?, release_lease_until=? WHERE team=? AND agent=?',
    'other-1', attempt, Date.now() - 1_000, team.id, 'lead1');
  store.database.run('UPDATE attempts SET ended_at=? WHERE id=?', Date.now(), attempt);
  OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.scale', requestId: 'recover',
    team: team.id, remove: 'lead1', reason: 'retry after a lost window' }));
  const history = store.database.get(
    "SELECT detail FROM teams_history WHERE team=? AND event='scale_remove'", team.id) as { detail: string };
  assert.match(String(history.detail), /attempt release unverified/);
  assert.equal(store.database.get('SELECT left_at FROM team_members WHERE team=? AND agent=?', team.id, 'lead1')!.left_at !== null, true);
  store.close();
});

test('two panes in one tab close the tab once', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new FakeTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('create'))).result.team!;
  const tab = String((store.database.get('SELECT tab FROM provisioned_panes WHERE team=? AND agent=?', team.id, 'lead1') as any).tab);
  store.database.run(
    "INSERT INTO provisioned_panes (team,agent,pane,tab,created_at) SELECT team,agent,'w9:p0',tab,created_at" +
    ' FROM provisioned_panes WHERE team=? AND agent=?', team.id, 'lead1');
  OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.scale', requestId: 'same-tab',
    team: team.id, remove: 'lead1', reason: 'two panes one tab' }));
  const history = store.database.get(
    "SELECT detail FROM teams_history WHERE team=? AND event='scale_remove'", team.id) as { detail: string };
  assert.match(String(history.detail), /closed 2 pane\(s\), 1 tab\(s\)/);
  assert.equal(store.database.get('SELECT tab FROM provisioned_panes WHERE team=? AND agent=? LIMIT 1', team.id, 'lead1')!.tab, tab);
  store.close();
});

test('a failed close clears the planned attempt so a later release is not "unverified"', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new FakeTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('create'))).result.team!;
  const attempt = store.bind('lead1', 'lead-a').attemptId;
  terminator.fail = true;
  assert.throws(() => store.execute(owner, { op: 'team.scale', requestId: 'fail-close',
    team: team.id, remove: 'lead1', reason: 'close fails' }));
  const cleared = store.database.get('SELECT release_attempt FROM provisioned_panes WHERE team=? AND agent=?', team.id, 'lead1') as any;
  assert.equal(cleared.release_attempt, null);
  // The session then ends normally; the later release must not claim a lost window.
  store.database.run('UPDATE attempts SET ended_at=? WHERE id=?', Date.now(), attempt);
  terminator.fail = false;
  OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.scale', requestId: 'later-release',
    team: team.id, remove: 'lead1', reason: 'later release' }));
  const history = store.database.get(
    "SELECT detail FROM teams_history WHERE team=? AND event='scale_remove' AND request_id=?", team.id, 'later-release') as any;
  assert.match(String(history.detail), /attempt ended: no live attempt at decision/);
  store.close();
});

test('a rewritten release intent reports the intent change, not a closed pane', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new FakeTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('create'))).result.team!;
  terminator.onClose = () => store.database.run(
    "UPDATE provisioned_panes SET release_actor='intruder', release_request='intruder-1' WHERE team=? AND agent=?",
    team.id, 'lead1');
  assert.throws(() => store.execute(owner, { op: 'team.scale', requestId: 'rewritten',
    team: team.id, remove: 'lead1', reason: 'intent rewritten' }),
  { code: 'CONFLICT', message: /release intent changed/ });
  assert.equal(store.database.get('SELECT left_at FROM team_members WHERE team=? AND agent=?', team.id, 'lead1')!.left_at, null);
  store.close();
});

test('a session that releases itself during the close is recorded, not refused', t => {
  const f = orgFixture(t), panes = new FakePanes(), terminator = new FakeTerminator();
  const store = f.open(new FakeLaunch(), panes, terminator), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, compose('create'))).result.team!;
  const member = store.bind('lead1', 'lead-self');
  // Closing the pane fires session_shutdown -> Store.release, which ends the attempt first.
  terminator.onClose = () => store.database.run(
    'UPDATE attempts SET ended_at=? WHERE id=?', Date.now(), member.attemptId);
  OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.scale', requestId: 'self-release',
    team: team.id, remove: 'lead1', reason: 'session released itself' }));
  const history = store.database.get(
    "SELECT detail FROM teams_history WHERE team=? AND event='scale_remove'", team.id) as { detail: string };
  assert.match(String(history.detail), /attempt ended during the close \(not recorded by this request\)/);
  assert.equal(store.database.get('SELECT left_at FROM team_members WHERE team=? AND agent=?', team.id, 'lead1')!.left_at !== null, true);
  assert.equal(store.database.get("SELECT COUNT(*) AS n FROM provisioned_panes WHERE team=? AND release_state='planned'", team.id)!.n, 0);
  store.close();
});
