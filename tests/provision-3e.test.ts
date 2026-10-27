import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import { LaunchError } from '../src/errors.ts';
import { createHerdrPaneProvider, launchCommand, sessionDir } from '../src/herdr.ts';
import { MAX_PANES_PER_TAB, planPane } from '../src/panes.ts';
import { launchName } from '../src/storage/launch.ts';
import { LaunchPageSchema, OrgMutationEnvelopeSchema } from '../src/types/protocol.ts';
import { LaunchProfileSchema } from '../src/types/org.ts';
import type { LaunchInput, Launcher, PaneProvider } from '../src/types/org.ts';
import { fixture } from './helpers.ts';

function teamsBlueprint(root: string): any {
  return {
    version: 1,
    templates: {
      pipeline: {
        memberSlots: [{ role: 'lead', count: 1, profile: 'provisioned' },
          { role: 'worker', count: 2, profile: 'provisioned' }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 3, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'owner' },
      },
      pinned: {
        memberSlots: [{ role: 'lead', count: 1, profile: 'pinned' },
          { role: 'worker', count: 2, profile: 'pinned' }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 3, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'owner' },
      },
      squad: {
        memberSlots: [{ role: 'worker', count: 5, profile: 'provisioned' }],
        topology: { mode: 'mesh', rounds: 2, convergerRole: 'worker' },
        bounds: { minMembers: 5, maxMembers: 5, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'owner' },
      },
      crew: {
        memberSlots: [{ role: 'worker', count: 5, profile: 'provisioned' }],
        topology: { mode: 'mesh', rounds: 2, convergerRole: 'worker' },
        bounds: { minMembers: 4, maxMembers: 5, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'owner' },
      },
    },
    taskKinds: { implement: { template: 'pipeline' } },
    caps: { maxTeams: 4, maxMembersPerTeam: 6, maxActiveAssignments: 4, maxClaimsPerAssignment: 4, meshMaxRounds: 2 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true, compose: { templates: ['pipeline', 'squad', 'crew', 'pinned'] }, scale: { templates: ['pipeline', 'squad', 'crew'], scope: 'all' }, retireOwn: 'all' },
      lead: { mayAssign: true, mayDispatch: true, compose: { templates: ['pipeline', 'squad', 'crew', 'pinned'] }, scale: { templates: ['pipeline', 'squad', 'crew'], scope: 'all' }, retireOwn: 'all' },
      worker: { mayAssign: false, mayDispatch: false, retireOwn: 'none' },
    },
    launchProfiles: {
      provisioned: { kind: 'pi', executable: 'pi', model: 'openai-codex/gpt-6.1-sol',
        cwd: root, arguments: ['--thinking', 'low'], timeoutMs: 30000 },
      freshTab: { kind: 'pi', executable: 'pi', model: 'openai-codex/gpt-6.1-sol',
        cwd: root, arguments: [], newTab: true, timeoutMs: 30000 },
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
    { id: 'worker1', role: 'worker', team: 'main' },
    { id: 'worker2', role: 'worker', team: 'main' },
    { id: 'worker3', role: 'worker', team: 'main' },
    { id: 'worker4', role: 'worker', team: 'main' },
    { id: 'worker5', role: 'worker', team: 'main' },
  );
  f.manifest.humanFacingRole = 'lead';
  f.setTeams(teamsBlueprint(realpathSync(f.root)));
  return f;
}
const roster = [
  { agent: 'lead1', role: 'lead', profile: 'provisioned' },
  { agent: 'worker1', role: 'worker', profile: 'provisioned' },
];
class FakePanes implements PaneProvider {
  calls: Array<{ team: string; label: string; newTab: boolean; cwd?: string; env?: Readonly<Record<string, string>> }> = [];
  renames: Array<[string, string]> = [];
  mode: 'ok' | 'fail' = 'ok';
  provide(team: string, label: string, options?: { newTab?: boolean; cwd?: string; env?: Readonly<Record<string, string>> }) {
    this.calls.push({ team, label, newTab: Boolean(options?.newTab), cwd: options?.cwd, env: options?.env });
    if (this.mode === 'fail') throw new LaunchError('simulated provisioning failure', true);
    const tab = options?.newTab ? 'w9:t' + (90 + this.calls.length) : 'w9:t90';
    return { pane: 'w9:p' + (90 + this.calls.length), tab };
  }
  renameTab(tab: string, label: string) { this.renames.push([tab, label]); }
}
class FakeLaunch implements Launcher {
  calls: LaunchInput[] = [];
  launch(input: LaunchInput) {
    this.calls.push(input);
    return { name: input.name, pane: input.pane ?? input.profile.pane ?? '', status: 'idle' };
  }
}
const free = (pane: string) => ({ pane, agent: null });
const busy = (pane: string) => ({ pane, agent: 'pi' });
const tab = (tabId: string, label: string, panes: Array<{ pane: string; agent: string | null }>) => ({ tabId, label, panes });

test('pane layout keeps a 2x2 cap per tab and overflows the label series', () => {
  assert.equal(MAX_PANES_PER_TAB, 4);
  assert.deepEqual(planPane([], 'lead'), { action: 'create', label: 'lead' });
  assert.deepEqual(planPane([tab('w9:t1', 'lead', [free('w9:p1')])], 'lead'),
    { action: 'reuse', pane: 'w9:p1' });
  assert.deepEqual(planPane([tab('w9:t1', 'lead', [busy('w9:p1')])], 'lead'),
    { action: 'split', tabId: 'w9:t1', pane: 'w9:p1', direction: 'right' });
  assert.deepEqual(planPane([tab('w9:t1', 'lead', [busy('w9:p1'), busy('w9:p2')])], 'lead'),
    { action: 'split', tabId: 'w9:t1', pane: 'w9:p1', direction: 'down' });
  assert.deepEqual(planPane([tab('w9:t1', 'lead', [busy('w9:p1'), busy('w9:p2'), busy('w9:p3')])], 'lead'),
    { action: 'split', tabId: 'w9:t1', pane: 'w9:p3', direction: 'down' });
  const full = tab('w9:t1', 'lead', [free('w9:p1'), busy('w9:p2'), busy('w9:p3'), busy('w9:p4')]);
  assert.equal(full.panes.length, MAX_PANES_PER_TAB);
  assert.deepEqual(planPane([full], 'lead'), { action: 'create', label: 'lead-1' });
  assert.deepEqual(planPane([full, tab('w9:t2', 'lead-1', [free('w9:p5')])], 'lead'),
    { action: 'reuse', pane: 'w9:p5' });
  const secondFull = tab('w9:t2', 'lead-1', [busy('w9:p5'), busy('w9:p6'), busy('w9:p7'), busy('w9:p8')]);
  assert.deepEqual(planPane([full, secondFull], 'lead'), { action: 'create', label: 'lead-2' });
  assert.deepEqual(planPane([tab('w9:t1', 'lead', [free('w9:p1')])], 'lead', { newTab: true }),
    { action: 'create', label: 'lead-1' });
  assert.deepEqual(planPane([tab('w9:t1', 'other', [free('w9:p1')])], 'lead'),
    { action: 'create', label: 'lead' });
});

test('the Herdr provider creates the overflow tab, splits inside the cap and fails closed', () => {
  const listing = (label: string, panes: Array<{ pane: string; agent: string | null }>) =>
    (args: string[]) => {
      calls.push(args);
      if (args[0] === 'tab' && args[1] === 'list') return { result: { type: 'tab_list',
        tabs: [{ tab_id: 'w9:t1', label }] } };
      if (args[0] === 'pane' && args[1] === 'list') return { result: { type: 'pane_list',
        panes: panes.map((pane, index) => ({ pane_id: pane.pane, tab_id: 'w9:t1',
          agent: pane.agent ?? undefined, revision: index })) } };
      return { result: { type: 'tab_created', root_pane: { pane_id: 'w9:p5' },
        tab: { tab_id: 'w9:t2', label: 'lead-1' } } };
    };
  let calls: string[][] = [];
  const full = ['w9:p1', 'w9:p2', 'w9:p3', 'w9:p4'].map(busy);
  assert.deepEqual(createHerdrPaneProvider(listing('lead', full), 'w9').provide('team-1', 'lead', { cwd: '/work' }),
    { pane: 'w9:p5', tab: 'w9:t2' });
  assert.deepEqual(calls.at(-1), ['tab', 'create', '--workspace', 'w9', '--label', 'lead-1', '--no-focus', '--cwd', '/work']);
  calls = [];
  createHerdrPaneProvider(listing('lead', full), 'w9').provide('team-1', 'lead',
    { cwd: '/work', env: { MANIFOLD_TEST_NATS: 'nats://127.0.0.1:4222' } });
  assert.deepEqual(calls.at(-1), ['tab', 'create', '--workspace', 'w9', '--label', 'lead-1', '--no-focus', '--cwd', '/work',
    '--env', 'MANIFOLD_TEST_NATS=nats://127.0.0.1:4222']);
  calls = [];
  const provider = createHerdrPaneProvider(args => {
    calls.push(args);
    if (args[0] === 'tab' && args[1] === 'list') return { result: { tabs: [{ tab_id: 'w9:t1', label: 'team-x' }] } };
    if (args[0] === 'pane' && args[1] === 'list') return { result: { panes: [
      { pane_id: 'w9:p1', tab_id: 'w9:t1', agent: 'pi' },
      { pane_id: 'w9:p2', tab_id: 'w9:t1', agent: 'pi' }] } };
    return { result: { pane: { pane_id: 'w9:p3' } } };
  }, 'w9');
  assert.deepEqual(provider.provide('team-x', 'team-x'), { pane: 'w9:p3', tab: 'w9:t1' });
  assert.deepEqual(calls.at(-1), ['pane', 'split', 'w9:p1', '--direction', 'down', '--no-focus']);
  const broken = createHerdrPaneProvider(() => ({ result: { type: 'tab_list' } }), 'w9');
  assert.throws(() => broken.provide('team-1', 'lead'),
    (error: unknown) => error instanceof LaunchError && error.uncertain === false);
});

test('workspace pinning ignores a foreign same-label tab and creates only in the selected workspace', () => {
  const calls: string[][] = [];
  const provider = createHerdrPaneProvider(args => {
    calls.push(args);
    if (args[1] === 'list' && args[0] === 'tab') return { result: { tabs: [
      { tab_id: 'w8:t1', label: 'team-test' },
    ] } };
    if (args[1] === 'list' && args[0] === 'pane') return { result: { panes: [
      { pane_id: 'w8:p1', tab_id: 'w8:t1' },
    ] } };
    return { result: { tab: { tab_id: 'w9:t2' }, root_pane: { pane_id: 'w9:p2' } } };
  }, 'w9');
  assert.deepEqual(provider.provide('test', 'team-test'), { pane: 'w9:p2', tab: 'w9:t2' });
  assert.deepEqual(calls, [
    ['tab', 'list', '--workspace', 'w9'], ['pane', 'list', '--workspace', 'w9'],
    ['tab', 'create', '--workspace', 'w9', '--label', 'team-test', '--no-focus'],
  ]);
  const before = calls.length;
  assert.throws(() => provider.renameTab('w8:t1', 'team-test'), /foreign workspace/);
  assert.equal(calls.length, before);
  provider.renameTab('w9:t2', 'team-test-1-of-2');
  assert.deepEqual(calls.at(-1), ['tab', 'rename', 'w9:t2', 'team-test-1-of-2']);
});

test('missing caller workspace refuses provisioning before any Herdr effect', () => {
  let calls = 0;
  const provider = createHerdrPaneProvider(() => { calls++; return undefined; }, '');
  assert.throws(() => provider.provide('test', 'team-test'), /caller workspace is required/);
  assert.throws(() => provider.renameTab('w9:t1', 'team-test'), /caller workspace is required/);
  assert.equal(calls, 0);
});

test('a foreign creation response is never accepted as a launch pane', () => {
  const provider = createHerdrPaneProvider(args => {
    if (args[1] === 'list') return { result: { tabs: [], panes: [] } };
    return { result: { tab: { tab_id: 'w8:t1' }, root_pane: { pane_id: 'w8:p1' } } };
  }, 'w9');
  assert.throws(() => provider.provide('test', 'team-test'), /outside the selected workspace/);
});

test('launching a created team provisions and records one team-scoped pane per unbound member', t => {
  const f = orgFixture(t), panes = new FakePanes(), launcher = new FakeLaunch();
  const store = f.open(launcher, panes), owner = store.bind('human', 'owner');
  const result = OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.compose',
    requestId: 'create-3e', template: 'pipeline', size: roster.length, reason: '3e probe', launch: true })).result;
  const team = result.team!.id;
  assert.equal(result.team!.state, 'active');
  assert.deepEqual(panes.calls.map(call => call.label).sort(), ['lead', 'team-' + result.team!.name].sort());
  assert.deepEqual(panes.calls.map(call => call.team), [team, team]);
  assert.ok(panes.calls.every(call => call.newTab === false && call.cwd !== undefined));
  const rows = result.launches!;
  const byAgent = new Map(rows.map(row => [row.agent, row]));
  assert.equal(byAgent.get('lead1')!.name, 'lead-lead1');
  assert.equal(byAgent.get('worker1')!.name, launchName(result.team!.name, 'worker1', false));
  const rowPanes = rows.map(row => row.pane).sort();
  assert.deepEqual(rowPanes, ['w9:p91', 'w9:p92']);
  assert.ok(rows.every(row => row.state === 'launched' && row.observedPane === row.pane));
  assert.deepEqual(launcher.calls.map(call => call.pane).sort(), rowPanes);
  assert.equal(Number(store.database.get("SELECT COUNT(*) AS n FROM launches WHERE pane=''")!.n), 0);
  assert.equal(LaunchPageSchema.parse(store.execute(owner, { op: 'org.launches', intent: result.intent! })).items.length, 2);
  const recorded = rows[0].pane;
  assert.throws(() => store.database.run("UPDATE launches SET pane='w9:pX' WHERE id=?", rows[0].id));
  assert.equal(store.database.get('SELECT pane FROM launches WHERE id=?', rows[0].id)!.pane, recorded);
});

test('launch layout follows the policy humanFacingRole instead of the literal lead role', t => {
  const f = orgFixture(t), panes = new FakePanes(), launcher = new FakeLaunch();
  f.manifest.humanFacingRole = 'worker';
  f.manifest.agents = f.manifest.agents.map(agent =>
    agent.id === 'worker1' || agent.role !== 'worker' ? agent : { ...agent, role: 'lead' });
  f.save();
  const store = f.open(launcher, panes), owner = store.bind('human', 'owner');
  const result = OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.compose',
    requestId: 'create-policy-lead', template: 'pipeline', size: roster.length, reason: 'policy lead probe', launch: true })).result;
  const byAgent = new Map(result.launches!.map(row => [row.agent, row]));
  assert.equal(byAgent.get('worker1')!.name, launchName(result.team!.name, 'worker1', true));
  assert.equal(byAgent.get('lead1')!.name, launchName(result.team!.name, 'lead1', false));
  assert.deepEqual(panes.calls.map(call => call.label).sort(), ['lead', 'team-' + result.team!.name].sort());
  assert.equal(panes.calls.filter(call => call.label === 'lead').length, 1);
});

test('a profile that pins a pane never provisions and keeps the 3c launch path', t => {
  const f = orgFixture(t), panes = new FakePanes(), launcher = new FakeLaunch();
  const store = f.open(launcher, panes), owner = store.bind('human', 'owner');
  const result = OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.compose',
    requestId: 'create-pinned', template: 'pinned', size: roster.length,
    reason: 'pinned pane', launch: true })).result;
  assert.equal(panes.calls.length, 0);
  assert.ok(result.launches!.every(row => row.pane === 'w9:p2' && row.state === 'launched'));
});

test('scaling a team provisions the added member with its layout hint', t => {
  const f = orgFixture(t), panes = new FakePanes(), launcher = new FakeLaunch();
  const store = f.open(launcher, panes), owner = store.bind('human', 'owner');
  const created = OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.compose',
    requestId: 'create-scale', template: 'pipeline', size: roster.length, reason: 'no launch yet', launch: false })).result;
  assert.equal(panes.calls.length, 0);
  const scaled = OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.scale',
    requestId: 'scale-3e', team: created.team!.id, add: { agent: 'worker2', role: 'worker', profile: 'freshTab' },
    reason: 'capacity', launch: true })).result;
  assert.equal(panes.calls.length, 1);
  assert.equal(panes.calls[0].label, 'team-' + created.team!.name);
  assert.equal(panes.calls[0].newTab, true);
  const row = scaled.launches![0];
  assert.equal(row.agent, 'worker2');
  assert.equal(row.purpose, 'scale');
  assert.equal(row.pane, 'w9:p91');
  assert.equal(row.name, launchName(created.team!.name, 'worker2', false));
  assert.equal(row.state, 'launched');
});

test('a launch is never provisioned twice, on replay or on a late retry', t => {
  const f = orgFixture(t), panes = new FakePanes(), launcher = new FakeLaunch();
  const store = f.open(launcher, panes), owner = store.bind('human', 'owner');
  const request = { op: 'team.compose', requestId: 'create-once', template: 'pipeline',
    size: roster.length, reason: 'one provisioning', launch: true } as const;
  const result = OrgMutationEnvelopeSchema.parse(store.execute(owner, request)).result;
  assert.equal(panes.calls.length, 2);
  const replay = OrgMutationEnvelopeSchema.parse(store.execute(owner, request)).result;
  assert.deepEqual(replay.launches!.map(row => row.pane), result.launches!.map(row => row.pane));
  assert.equal(panes.calls.length, 2);
  assert.throws(() => store.execute(owner, { op: 'team.launch', requestId: 'late-launch', intent: result.intent! }),
    { code: 'CONFLICT' });
  assert.equal(panes.calls.length, 2);
});

test('a provisioning failure is a definite pre-effect failure and is never retried', t => {
  const f = orgFixture(t), panes = new FakePanes(), launcher = new FakeLaunch();
  const store = f.open(launcher, panes), owner = store.bind('human', 'owner');
  panes.mode = 'fail';
  const result = OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.compose',
    requestId: 'create-fail', template: 'pipeline', size: roster.length, reason: 'fail closed', launch: true })).result;
  assert.ok(result.launches!.every(row => row.state === 'failed' && row.pane === ''));
  assert.ok(result.launches!.every(row => /Pane provisioning failed/.test(row.detail!)));
  assert.equal(launcher.calls.length, 0);
  assert.equal(panes.calls.length, 2);
  assert.equal(store.database.get('SELECT reconciled_outcome FROM creation_intents WHERE id=?', result.intent!)!.reconciled_outcome, 'failed');
  assert.throws(() => store.execute(owner, { op: 'team.launch', requestId: 'retry-fail', intent: result.intent! }),
    { code: 'CONFLICT' });
  assert.equal(panes.calls.length, 2);
});

test('a launch profile either pins a pane or provisions one, never both', () => {
  const profile = { kind: 'pi', executable: 'pi', model: 'openai-codex/gpt-6.1-sol', cwd: '/work', arguments: [] };
  assert.equal(LaunchProfileSchema.parse(profile).newTab, false);
  assert.equal(LaunchProfileSchema.parse({ ...profile, tab: 'lead', newTab: true }).tab, 'lead');
  assert.throws(() => LaunchProfileSchema.parse({ ...profile, pane: 'w9:p2', tab: 'lead' }),
    /either pins a pane or provisions one/);
  assert.throws(() => LaunchProfileSchema.parse({ ...profile, pane: 'w9:p2', newTab: true }),
    /either pins a pane or provisions one/);
  assert.throws(() => LaunchProfileSchema.parse({ ...profile, tab: 'not a label' }), /Herdr-safe label/);
});

test('without an injected pane provider a provisioned profile fails closed', t => {
  const f = orgFixture(t);
  const store = f.open(), owner = store.bind('human', 'owner');
  const result = OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.compose',
    requestId: 'create-bare', template: 'pipeline', size: roster.length, reason: 'no provider', launch: true })).result;
  assert.ok(result.launches!.every(row => row.state === 'failed' && row.pane === ''));
  assert.ok(result.launches!.every(row => /No pane provider is configured/.test(row.detail!)));
  assert.equal(store.database.get('SELECT reconciled_outcome FROM creation_intents WHERE id=?', result.intent!)!.reconciled_outcome, 'failed');
});

test('working names stay team-scoped, bounded and unique', () => {
  const team = 'f'.repeat(36), agent = 'w'.repeat(40);
  const herdrName = /^[a-z][a-z0-9_-]{0,31}$/;
  assert.equal(launchName('t1', 'lead1', true), 'lead-lead1');
  assert.equal(launchName('small-squad', 'w01', false), 'team-small-squad-w01');
  const bounded = launchName(team, agent, false);
  assert.ok(bounded.length <= 32);
  assert.match(bounded, herdrName);
  assert.notEqual(bounded, launchName(team, agent, true));
  assert.notEqual(bounded, launchName(team, agent + 'x', false));
  assert.notEqual(bounded, launchName('other-team', agent, false));
  const lead = launchName(team, agent, true);
  assert.ok(lead.length <= 32);
  assert.match(lead, herdrName);
  const unsafe = launchName('Small.Squad', 'A.B_C', false);
  assert.match(unsafe, herdrName);
  assert.equal(unsafe, 'team-small-squad-a-b_c');
});


test('a named five-member team gets x-of-y tabs and exact 2x2 page hints', t => {
  const f = orgFixture(t), panes = new FakePanes(), launcher = new FakeLaunch();
  const store = f.open(launcher, panes), owner = store.bind('human', 'owner');
  const members = [1, 2, 3, 4, 5].map(index =>
    ({ agent: 'worker' + index, role: 'worker', profile: 'provisioned' }));
  const result = OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.compose',
    requestId: 'create-pages', template: 'squad', name: 'small-squad', size: members.length,
    reason: 'five-member page probe', launch: true })).result;
  assert.equal(result.team!.name, 'small-squad');
  assert.equal(panes.calls.length, 5);
  assert.equal(panes.calls.filter(call => call.label === 'team-small-squad-1-of-2').length, 4);
  assert.equal(panes.calls.filter(call => call.label === 'team-small-squad-2-of-2').length, 1);
  assert.equal(panes.calls.filter(call => call.newTab).length, 1);
  assert.equal(panes.calls.find(call => call.newTab)!.label, 'team-small-squad-2-of-2');
  assert.deepEqual(result.launches!.map(row => row.name).sort(), [1, 2, 3, 4, 5]
    .map(index => 'team-small-squad-worker' + index).sort());
  assert.ok(result.launches!.every(row => row.state === 'launched'));
  assert.throws(() => store.execute(owner, { op: 'team.compose', requestId: 'duplicate-name',
    template: 'squad', name: 'small-squad', size: members.length, reason: 'duplicate', launch: false }),
  /is held by team .*pick another name/);
});

test('the store forwards only the manifest server reference to launch panes', t => {
  const previous = process.env.MANIFOLD_TEST_NATS;
  process.env.MANIFOLD_TEST_NATS = 'nats://127.0.0.1:4222';
  t.after(() => { if (previous === undefined) delete process.env.MANIFOLD_TEST_NATS;
  else process.env.MANIFOLD_TEST_NATS = previous; });
  const f = orgFixture(t), panes = new FakePanes(), launcher = new FakeLaunch();
  const store = f.open(launcher, panes), owner = store.bind('human', 'owner');
  OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.compose', requestId: 'create-env',
    template: 'pipeline', size: roster.length, reason: 'env probe', launch: true }));
  assert.deepEqual(panes.calls[0].env, { MANIFOLD_TEST_NATS: 'nats://127.0.0.1:4222' });
});


test('scaling a four-member team relabels its page and starts -2-of-2', t => {
  const f = orgFixture(t), panes = new FakePanes(), launcher = new FakeLaunch();
  const store = f.open(launcher, panes), owner = store.bind('human', 'owner');
  const four = [1, 2, 3, 4].map(index =>
    ({ agent: 'worker' + index, role: 'worker', profile: 'provisioned' }));
  const created = OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.compose',
    requestId: 'create-crew', template: 'crew', name: 'crew-four', size: four.length,
    reason: 'four-member page', launch: true })).result;
  assert.equal(created.team!.name, 'crew-four');
  assert.equal(panes.calls.filter(call => call.label === 'team-crew-four').length, 4);
  assert.equal(panes.renames.length, 0);
  const scaled = OrgMutationEnvelopeSchema.parse(store.execute(owner, { op: 'team.scale',
    requestId: 'scale-crew', team: created.team!.id,
    add: { agent: 'worker5', role: 'worker', profile: 'provisioned' },
    reason: 'fifth member', launch: true })).result;
  assert.deepEqual(panes.renames, [['w9:t90', 'team-crew-four-1-of-2']]);
  assert.equal(panes.calls.at(-1)!.label, 'team-crew-four-2-of-2');
  assert.equal(panes.calls.at(-1)!.newTab, true);
  assert.equal(scaled.launches![0].state, 'launched');
});

test('launcher sessions live under the ignored runtime directory and stay path-bounded', () => {
  const root = '/work/project';
  const dir = sessionDir(root, 'worker1');
  assert.equal(dir, join(root, '.pi/manifold/sessions/worker1'));
  assert.equal(relative(root, dir), join('.pi/manifold/sessions/worker1'));
  const profile = LaunchProfileSchema.parse({ kind: 'pi', executable: 'pi', model: 'test/model',
    cwd: root, arguments: [] });
  const command = launchCommand('lead-lead1', profile, 'w9:p2', { agent: 'lead1', root });
  assert.equal(command[command.indexOf('--session-dir') + 1], dir.replace('worker1', 'lead1'));
  assert.throws(() => launchCommand('escape', profile, 'w9:p2', { agent: '../escape', root }), LaunchError);
  const ignore = readFileSync(join(process.cwd(), '.gitignore'), 'utf8').split('\n');
  assert.ok(ignore.includes('.pi/manifold/sessions/'), 'runtime session directory must be ignored');
});
