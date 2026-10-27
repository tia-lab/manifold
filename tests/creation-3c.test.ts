import test from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { LaunchError } from '../src/errors.ts';
import { validateTeamsBlueprint } from '../src/teams-blueprint.ts';
import { launchCommand, validateLaunchProfiles } from '../src/herdr.ts';
import { LaunchPageSchema, OrgMutationEnvelopeSchema, TeamPageSchema } from '../src/types/protocol.ts';
import type { LaunchInput, Launcher } from '../src/types/org.ts';
import { fixture } from './helpers.ts';

function teamsBlueprint(root: string): any {
  return {
    version: 1,
    templates: {
      pipeline: {
        memberSlots: [{ role: 'lead', count: 1, profile: 'pi' },
          { role: 'worker', count: 2, profile: 'pi' }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 3, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'owner' },
      },
      broken: {
        memberSlots: [{ role: 'lead', count: 1, profile: 'unapproved' },
          { role: 'worker', count: 1, profile: 'unapproved' }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 2, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'owner' },
      },
    },
    taskKinds: { implement: { template: 'pipeline' } },
    caps: { maxTeams: 4, maxMembersPerTeam: 3, maxActiveAssignments: 4, maxClaimsPerAssignment: 4, meshMaxRounds: 2 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true, compose: { templates: ['pipeline', 'broken'] }, scale: { templates: ['pipeline'], scope: 'all' }, retireOwn: 'all' },
      lead: { mayAssign: true, mayDispatch: true, compose: { templates: ['pipeline', 'broken'] }, scale: { templates: ['pipeline'], scope: 'all' }, retireOwn: 'all' },
      worker: { mayAssign: false, mayDispatch: false, retireOwn: 'none' },
    },
    launchProfiles: {
      pi: { kind: 'pi', executable: 'pi', model: 'openai-codex/gpt-6.1-sol', cwd: root,
        arguments: ['--thinking', 'low'], pane: 'w9:p2', timeoutMs: 30000 },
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
    { id: 'worker1', role: 'worker', team: 'main' },
    { id: 'worker2', role: 'worker', team: 'main' },
    { id: 'worker3', role: 'worker', team: 'main' },
  );
  f.setTeams(teamsBlueprint(realpathSync(f.root)));
  return f;
}
const roster = [
  { agent: 'lead1', role: 'lead', profile: 'pi' },
  { agent: 'worker1', role: 'worker', profile: 'pi' },
];
class FakeLauncher implements Launcher {
  calls: LaunchInput[] = [];
  mode: 'ok' | 'uncertain' | 'failed' = 'ok';
  launch(input: LaunchInput) {
    this.calls.push(input);
    if (this.mode === 'uncertain') throw new LaunchError('simulated uncertain launch', true);
    if (this.mode === 'failed') throw new LaunchError('simulated launch failure', false);
    return { name: input.name, pane: input.pane ?? input.profile.pane ?? '', status: 'idle' };
  }
}
const create = (requestId = 'create', launch = true) => ({ op: 'team.compose', requestId,
  template: 'pipeline', size: roster.length, reason: '3c launch probe', launch } as const);
const reconcile = (requestId: string, intent: string, launchRow: { name: string; pane: string }) => ({
  op: 'team.reconcile', requestId, intent, outcome: 'success' as const,
  observedName: launchRow.name, observedPane: launchRow.pane, evidence: 'observed in Herdr',
});

test('team.create launches unbound approved members through the injected launcher', t => {
  const f = orgFixture(t), fake = new FakeLauncher(), store = f.open(fake), owner = store.bind('human', 'owner');
  const result = OrgMutationEnvelopeSchema.parse(store.execute(owner, create())).result;
  assert.equal(result.team!.state, 'active');
  assert.equal(fake.calls.length, 2);
  assert.equal(result.intent, result.launches![0].intent);
  assert.ok(result.launches!.every(launch => launch.state === 'launched'));
  assert.ok(result.launches!.every(launch => launch.observedName === launch.name));
  assert.equal(store.database.get('SELECT state FROM creation_intents WHERE id=?', result.intent!)!.state, 'reconciled');
  assert.equal(store.database.get('SELECT reconciled_outcome FROM creation_intents WHERE id=?', result.intent!)!.reconciled_outcome, 'success');
  const page = LaunchPageSchema.parse(store.execute(owner, { op: 'org.launches', intent: result.intent! }));
  assert.equal(page.items.length, 2);
});

test('team.scale launches an added member only when requested and remains cap-checked', t => {
  const f = orgFixture(t), fake = new FakeLauncher(), store = f.open(fake), owner = store.bind('human', 'owner');
  store.execute(owner, create('create-no-launch', false));
  assert.equal(fake.calls.length, 0);
  const scaled = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.scale', requestId: 'scale-launch', team: TeamPageSchema.parse(store.execute(owner, { op: 'org.teams' })).items[0].id,
    add: { agent: 'worker2', role: 'worker', profile: 'pi' }, reason: 'capacity', launch: true,
  })).result;
  assert.equal(fake.calls.length, 1);
  assert.equal(scaled.launches![0].purpose, 'scale');
  assert.equal(scaled.launches![0].agent, 'worker2');
  assert.equal(scaled.launches![0].state, 'launched');
  assert.throws(() => store.execute(owner, { op: 'team.scale', requestId: 'scale-cap',
    team: scaled.team!.id, add: { agent: 'worker3', role: 'worker', profile: 'pi' },
    reason: 'cap check', launch: true }), { code: 'LIMIT' });
  assert.throws(() => store.execute(owner, { op: 'team.scale', requestId: 'remove-launch',
    team: scaled.team!.id, remove: 'worker2', reason: 'no launch on removal', launch: true }), { code: 'INVALID_REQUEST' });
});

test('uncertain launches block blind duplication until owner reconciliation', t => {
  const f = orgFixture(t), fake = new FakeLauncher(), store = f.open(fake), owner = store.bind('human', 'owner');
  const worker = store.bind('worker2', 'worker');
  fake.mode = 'uncertain';
  const result = OrgMutationEnvelopeSchema.parse(store.execute(owner, create('create-uncertain'))).result;
  assert.ok(result.launches!.every(launch => launch.state === 'uncertain'));
  assert.equal(store.database.get('SELECT state FROM creation_intents WHERE id=?', result.intent!)!.state, 'launch_requested');
  assert.throws(() => store.execute(owner, { op: 'team.launch', requestId: 'blind-retry', intent: result.intent! }),
    { code: 'CONFLICT' });
  assert.throws(() => store.execute(worker, reconcile('worker-reconcile', result.intent!,
    result.launches![0])), { code: 'DENIED' });
  const first = OrgMutationEnvelopeSchema.parse(store.execute(owner, reconcile('owner-reconcile-1', result.intent!,
    result.launches![0]))).result;
  assert.equal(first.launches![0].state, 'launched');
  assert.equal(store.database.get('SELECT state FROM creation_intents WHERE id=?', result.intent!)!.state, 'launch_requested');
  assert.equal(OrgMutationEnvelopeSchema.parse(store.execute(owner, reconcile('owner-reconcile-1', result.intent!,
    result.launches![0]))).result.launches![0].state, 'launched');
  const second = OrgMutationEnvelopeSchema.parse(store.execute(owner, reconcile('owner-reconcile-2', result.intent!,
    result.launches![1]))).result;
  assert.ok(second.launches!.every(launch => launch.state === 'launched'));
  assert.equal(store.database.get('SELECT state FROM creation_intents WHERE id=?', result.intent!)!.state, 'reconciled');
  assert.equal(fake.calls.length, 2);
  assert.throws(() => store.execute(owner, { op: 'team.launch', requestId: 'late-launch', intent: result.intent! }),
    { code: 'CONFLICT' });
});

test('definite launch failure reconciles the intent as failed without retrying', t => {
  const f = orgFixture(t), fake = new FakeLauncher(), store = f.open(fake), owner = store.bind('human', 'owner');
  fake.mode = 'failed';
  const result = OrgMutationEnvelopeSchema.parse(store.execute(owner, create('create-failed'))).result;
  assert.ok(result.launches!.every(launch => launch.state === 'failed'));
  assert.equal(store.database.get('SELECT reconciled_outcome FROM creation_intents WHERE id=?', result.intent!)!.reconciled_outcome, 'failed');
  assert.throws(() => store.execute(owner, { op: 'team.launch', requestId: 'retry-failed', intent: result.intent! }),
    { code: 'CONFLICT' });
  assert.equal(fake.calls.length, 2);
});

test('a proposed 3b intent launches into an active team and pending launches block retirement', t => {
  const f = orgFixture(t), fake = new FakeLauncher(), store = f.open(fake), owner = store.bind('human', 'owner');
  const proposed = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.propose', requestId: 'propose', template: 'pipeline', members: roster, reason: 'queue depth',
  })).result;
  assert.equal(proposed.team!.state, 'proposed');
  const launched = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.launch', requestId: 'launch-proposed', intent: proposed.intent!,
  })).result;
  assert.equal(launched.team!.state, 'active');
  assert.ok(launched.launches!.every(launch => launch.state === 'launched'));
  fake.mode = 'uncertain';
  const pending = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.scale', requestId: 'scale-pending', team: launched.team!.id,
    add: { agent: 'worker2', role: 'worker', profile: 'pi' }, reason: 'pending launch', launch: true,
  })).result;
  assert.equal(pending.launches![0].state, 'uncertain');
  store.execute(owner, { op: 'team.drain', requestId: 'drain', team: launched.team!.id });
  assert.equal(TeamPageSchema.parse(store.execute(owner, { op: 'org.teams' })).items[0].state, 'draining');
  assert.throws(() => store.execute(owner, { op: 'team.retire', requestId: 'retire', team: pending.team!.id }),
    { code: 'CONFLICT' });
});

test('already-bound members are skipped and need no launch profile', t => {
  const f = orgFixture(t), fake = new FakeLauncher(), store = f.open(fake), owner = store.bind('human', 'owner');
  store.bind('lead1', 'lead');
  store.bind('worker1', 'worker');
  const proposed = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.propose', requestId: 'propose-bound', template: 'pipeline',
    members: roster.map(member => ({ agent: member.agent, role: member.role })), reason: 'already running',
  })).result;
  const launched = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.launch', requestId: 'launch-bound', intent: proposed.intent!,
  })).result;
  assert.equal(fake.calls.length, 0);
  assert.equal(launched.launches!.length, 0);
  assert.equal(launched.team!.state, 'active');
  assert.equal(launched.team!.memberCount, 2);
  assert.equal(store.database.get('SELECT state FROM creation_intents WHERE id=?', proposed.intent!)!.state, 'reconciled');
});

test('a launch binds the agent identity, project root and session directory', t => {
  const f = orgFixture(t), fake = new FakeLauncher(), store = f.open(fake), owner = store.bind('human', 'owner');
  const valid = teamsBlueprint(f.root), root = realpathSync(f.root);
  const command = launchCommand('lead-lead1', valid.launchProfiles.pi, 'w9:p2', { agent: 'lead1', root });
  assert.deepEqual(command.slice(9), ['--', '--model', 'openai-codex/gpt-6.1-sol',
    '--manifold-agent', 'lead1', '--manifold-root', root, '--session-dir', join(root, '.pi/manifold/sessions/lead1'),
    '--thinking', 'low']);
  const worker = launchCommand('team-x-worker1', valid.launchProfiles.pi, 'w9:p2', { agent: 'worker1', root });
  assert.equal(worker[worker.indexOf('--session-dir') + 1], join(root, '.pi/manifold/sessions/worker1'));
  assert.equal(worker[worker.indexOf('--manifold-agent') + 1], 'worker1');
  const identity = worker.indexOf('--manifold-agent');
  assert.ok(identity > worker.indexOf('--'), 'identity flags are Pi arguments');
  assert.ok(identity < worker.indexOf('--thinking'), 'profile arguments follow the identity flags');
  assert.throws(() => launchCommand('x', valid.launchProfiles.pi, 'w9:p2', { agent: 'lead1', root: 'relative' }),
    (error: unknown) => error instanceof LaunchError && error.uncertain === false);
  for (const override of [['--manifold-agent', 'evil'], ['--manifold-root=/'], ['--session-dir', '/tmp/x']])
    assert.throws(() => validateTeamsBlueprint({ ...valid,
      launchProfiles: { pi: { ...valid.launchProfiles.pi, arguments: override } } }), { code: 'INVALID_REQUEST' });
  OrgMutationEnvelopeSchema.parse(store.execute(owner, create('create-identity')));
  assert.deepEqual(fake.calls.map(call => call.agent).sort(), ['lead1', 'worker1']);
  assert.ok(fake.calls.every(call => call.root === store.root));
});

test('launch profiles are strict, owner-path and never auto-spawn without launch', t => {
  const f = orgFixture(t), fake = new FakeLauncher(), store = f.open(fake), owner = store.bind('human', 'owner');
  const valid = teamsBlueprint(f.root);
  assert.doesNotThrow(() => validateTeamsBlueprint(valid));
  assert.doesNotThrow(() => validateLaunchProfiles(f.root, valid));
  for (const bad of [
    { ...valid.launchProfiles.pi, kind: 'codex' },
    { ...valid.launchProfiles.pi, executable: 'node' },
    { ...valid.launchProfiles.pi, arguments: ['--api-key=secret'] },
    { ...valid.launchProfiles.pi, arguments: ['TOKEN=abc'] },
    { ...valid.launchProfiles.pi, pane: 'not-a-pane' },
  ]) assert.throws(() => validateTeamsBlueprint({ ...valid, launchProfiles: { pi: bad } }), { code: 'INVALID_REQUEST' });
  assert.throws(() => validateLaunchProfiles(f.root, { ...valid,
    launchProfiles: { pi: { ...valid.launchProfiles.pi, cwd: '/' } } }), { code: 'INVALID_REQUEST' });
  const root = realpathSync(f.root);
  const command = launchCommand('mf-example', valid.launchProfiles.pi, 'w9:p2', { agent: 'lead1', root });
  assert.deepEqual(command.slice(0, 9), ['agent', 'start', 'mf-example', '--kind', 'pi', '--pane', 'w9:p2', '--timeout', '30000']);
  assert.deepEqual(command.slice(9), ['--', '--model', 'openai-codex/gpt-6.1-sol',
    '--manifold-agent', 'lead1', '--manifold-root', root, '--session-dir', join(root, '.pi/manifold/sessions/lead1'),
    '--thinking', 'low']);
  store.execute(owner, { op: 'team.compose', requestId: 'no-launch', template: 'pipeline',
    size: roster.length, reason: 'no launch requested', launch: false });
  assert.equal(fake.calls.length, 0);
  assert.throws(() => store.execute(owner, { op: 'team.compose', requestId: 'missing-profile',
    template: 'broken', size: 2, reason: 'bad', launch: true }),
  { code: 'INVALID_REQUEST' });
});
