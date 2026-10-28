import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fixture } from './helpers.ts';

function teams(root: string): any {
  return {
    version: 1,
    templates: {
      pipeline: {
        memberSlots: [{ role: 'lead', count: 1, profile: 'provisioned' },
          { role: 'worker', count: 1, profile: 'provisioned' }],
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
      worker: { mayAssign: false, mayDispatch: false, retireOwn: 'none' },
    },
    launchProfiles: { provisioned: { kind: 'pi', executable: 'pi', model: 'openai-codex/gpt-6.1-sol',
      cwd: root, arguments: [], timeoutMs: 30000 } },
  };
}
function orgFixture(t: Parameters<typeof fixture>[0], attempts: number) {
  const f = fixture(t);
  f.limits.maxActiveAttempts = attempts;
  f.limits.reservedAttempts = 0;
  f.manifest.roles.lead = { sendTo: [] };
  f.manifest.agents = f.manifest.agents.filter(agent => agent.id !== 'worker');
  f.manifest.agents.push(
    { id: 'lead1', role: 'lead', team: 'main' },
    { id: 'lead2', role: 'lead', team: 'main' },
    { id: 'worker1', role: 'worker', team: 'main' },
    { id: 'worker2', role: 'worker', team: 'main' },
  );
  f.setTeams(teams(f.root));
  return f;
}
const compose = (requestId: string, launch = true) => ({ op: 'team.compose' as const, requestId,
  template: 'pipeline', size: 2, reason: 'preflight probe', launch });

test('compose refuses when the attempt ceiling has no room for the new seats', t => {
  const f = orgFixture(t, 2), store = f.open(), owner = store.bind('human', 'owner');
  store.bind('lead1', 'lead');
  // Two live attempts against a ceiling of two: the two new seats cannot fit.
  assert.throws(() => store.execute(owner, compose('too-full')),
    { code: 'LIMIT', message: /seat\(s\) already committed/ });
});

test('a launched row without a bound attempt still counts toward the ceiling', t => {
  const f = orgFixture(t, 3), store = f.open(), owner = store.bind('human', 'owner');
  const database = new DatabaseSync(join(f.root, '.pi/manifold/state/manifold.sqlite'));
  try {
    database.prepare('INSERT INTO teams(id,template,name,topology_json,state,blueprint_digest,created_by,created_at) VALUES(?,?,?,?,?,?,?,?)')
      .run('team-ghost', 'pipeline', 'ghost', '{"mode":"sequential"}', 'forming', 'digest', 'human', Date.now());
    database.prepare("INSERT INTO creation_intents(id,team,template,members_json,proposed_by,state,reconciled_outcome) VALUES(?,?,?,?,?,?,?)")
      .run('intent-ghost', 'team-ghost', 'pipeline', '[]', 'human', 'launch_requested', null);
    database.prepare('INSERT INTO launches(id,intent,team,agent,purpose,profile,name,pane,state,requested_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run('launch-ghost', 'intent-ghost', 'team-ghost', 'ghost', 'create', 'provisioned', 'ghost', '', 'launched', Date.now(), Date.now());
  } finally { database.close(); }
  // One live attempt + one launched-unbound row + two new seats exceeds a ceiling of three.
  assert.throws(() => store.execute(owner, compose('launched-window')), { code: 'LIMIT' });
  // Membership-only composition consumes no seats and is therefore allowed.
  assert.equal((store.execute(owner, compose('membership-only', false)) as { ok: boolean }).ok, true);
});
