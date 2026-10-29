import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import manifold from '../src/extension.ts';
import { createHerdrLauncher } from '../src/herdr.ts';
import { LaunchError } from '../src/errors.ts';
import { Store } from '../src/storage/store.ts';
import { OrgMutationEnvelopeSchema } from '../src/types/protocol.ts';
import type { LaunchInput, Launcher, PaneProvider } from '../src/types/org.ts';
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { TSchema } from 'typebox';
import { fixture, stubTransport } from './helpers.ts';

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
      solo: {
        memberSlots: [{ role: 'worker', count: 1, profile: 'provisioned' }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 1, maxMembers: 1, maxConcurrentAssignments: 1 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'owner' },
      },
    },
    taskKinds: { implement: { template: 'pipeline' } },
    caps: { maxTeams: 4, maxMembersPerTeam: 3, maxActiveAssignments: 4, maxClaimsPerAssignment: 4, meshMaxRounds: 2 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true, compose: { templates: ['pipeline', 'solo'] }, scale: { templates: ['pipeline', 'solo'], scope: 'all' }, retireOwn: 'all' },
      lead: { mayAssign: true, mayDispatch: false, retireOwn: 'none' },
      worker: { mayAssign: false, mayDispatch: false, retireOwn: 'none' },
    },
    launchProfiles: {
      provisioned: { kind: 'pi', executable: 'pi', model: 'openai-codex/gpt-6.1-sol',
        cwd: root, arguments: [], timeoutMs: 30000 },
    },
  };
}

function orgFixture(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  f.manifest.roles.lead = { sendTo: [] };
  f.manifest.roles.worker = { sendTo: [] };
  f.manifest.agents.push(
    { id: 'lead1', role: 'lead', team: 'main' },
    { id: 'worker1', role: 'worker', team: 'main' },
    { id: 'worker2', role: 'worker', team: 'main' },
  );
  f.setTeams(teamsBlueprint(realpathSync(f.root)));
  return f;
}

const roster = [{ agent: 'lead1', role: 'lead', profile: 'provisioned' },
  { agent: 'worker1', role: 'worker', profile: 'provisioned' }];

class FakePanes implements PaneProvider {
  calls: Array<Readonly<Record<string, string>> | undefined> = [];
  onProvide?: () => void;
  provide(_team: string, _label: string, options?: { env?: Readonly<Record<string, string>> }) {
    this.calls.push(options?.env);
    this.onProvide?.();
    return { pane: 'w9:p' + (90 + this.calls.length), tab: 'w9:t90' };
  }
  renameTab() {}
}
class FakeLaunch implements Launcher {
  launch(input: LaunchInput) {
    return { name: input.name, pane: input.pane ?? input.profile.pane ?? '', status: 'idle' };
  }
}
class DefiniteFailureLaunch implements Launcher {
  launch(): { name: string; pane: string; status: string } {
    throw new LaunchError('definite launch failure', false);
  }
}
class DeferredLaunch implements Launcher {
  observing = true;
  onObserve?: (input: LaunchInput) => void;
  launch(input: LaunchInput) {
    return { name: input.name, pane: input.pane ?? input.profile.pane ?? '', status: 'launching' };
  }
  observe(input: LaunchInput) {
    this.onObserve?.(input);
    return this.observing
      ? { name: input.name, pane: input.pane ?? input.profile.pane ?? '', status: 'idle' }
      : undefined;
  }
}

function createTeam(store: Store, owner: ReturnType<Store['bind']>) {
  return OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.compose', requestId: 'create-env', template: 'pipeline', size: roster.length,
    reason: 'launch environment probe', launch: true,
  })).result;
}
function createSolo(store: Store, owner: ReturnType<Store['bind']>, id = 'create-solo') {
  return OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.compose', requestId: id, template: 'solo', size: 1,
    reason: 'launch liveness probe', launch: true,
  })).result;
}

test('a detached launch is observed and settled by the launch pump', t => {
  const f = orgFixture(t), panes = new FakePanes(), launcher = new DeferredLaunch();
  const store = new Store(f.root, { launcher, paneProvider: panes });
  t.after(() => store.close());
  const owner = store.bind('human', 'owner'), created = createTeam(store, owner);
  assert.ok(created.launches?.length);
  assert.ok(created.launches!.every(row => row.state === 'launching'));
  const first = created.launches![0];
  assert.equal(store.observeLaunches(Date.now()), created.launches!.length);
  assert.equal(String((store.database.get('SELECT state FROM launches WHERE id=?', first.id) as any).state), 'launched');
  const intent = String((store.database.get('SELECT state FROM creation_intents WHERE id=?', first.intent) as any).state);
  assert.equal(intent, 'reconciled');
});

test('an unobserved launch becomes uncertain and then self-heals to failed', t => {
  const f = orgFixture(t), panes = new FakePanes(), launcher = new DeferredLaunch();
  const store = new Store(f.root, { launcher, paneProvider: panes });
  t.after(() => store.close());
  const owner = store.bind('human', 'owner');
  launcher.observing = false;
  const created = createTeam(store, owner);
  const first = created.launches![0];
  const deadline = Date.now() + 35_000;
  assert.equal(store.observeLaunches(deadline), created.launches!.length);
  assert.equal(String((store.database.get('SELECT state FROM launches WHERE id=?', first.id) as any).state), 'uncertain');
  const updated = Number((store.database.get('SELECT updated_at FROM launches WHERE id=?', first.id) as any).updated_at);
  assert.equal(store.observeLaunches(updated + 40_000), created.launches!.length);
  assert.equal(String((store.database.get('SELECT state FROM launches WHERE id=?', first.id) as any).state), 'failed');
});

test('all requested rows are claimed before multi-row provisioning starts', t => {
  const f = orgFixture(t), panes = new FakePanes(), launcher = new DeferredLaunch();
  const store = new Store(f.root, { launcher, paneProvider: panes });
  t.after(() => store.close());
  launcher.observing = false;
  panes.onProvide = () => { store.observeLaunches(Date.now() + 40_000); };
  const owner = store.bind('human', 'owner'), created = createTeam(store, owner);
  assert.equal(created.launches!.length, 2);
  assert.ok(created.launches!.every(row => row.state !== 'failed'));
});

test('a stale pump tick cannot overwrite a completed manual reconcile', t => {
  const f = orgFixture(t), panes = new FakePanes(), launcher = new DeferredLaunch();
  const store = new Store(f.root, { launcher, paneProvider: panes });
  t.after(() => store.close());
  const owner = store.bind('human', 'owner'), created = createSolo(store, owner);
  const launch = created.launches![0];
  launcher.observing = false;
  launcher.onObserve = input => {
    if (input.name !== launch.name) return;
    store.execute(owner, { op: 'team.reconcile', requestId: 'manual-success', intent: launch.intent,
      outcome: 'success', observedName: launch.name, observedPane: launch.pane, evidence: 'manual observed' });
  };
  store.observeLaunches(Date.now());
  const row = store.database.get('SELECT state,detail FROM launches WHERE id=?', launch.id) as any;
  assert.equal(String(row.state), 'launched');
  assert.doesNotMatch(String(row.detail), /No agent observed/);
  assert.equal(String((store.database.get('SELECT state FROM creation_intents WHERE id=?', launch.intent) as any).state), 'reconciled');
});

test('an inferred launch failure can be corrected by an exact manual reconcile', t => {
  const f = orgFixture(t), panes = new FakePanes(), launcher = new DeferredLaunch();
  const store = new Store(f.root, { launcher, paneProvider: panes });
  t.after(() => store.close());
  const owner = store.bind('human', 'owner');
  launcher.observing = false;
  const created = createSolo(store, owner, 'create-inferred');
  const launch = created.launches![0];
  assert.equal(store.observeLaunches(Date.now() + 35_000), 1);
  const updated = Number((store.database.get('SELECT updated_at FROM launches WHERE id=?', launch.id) as any).updated_at);
  assert.equal(store.observeLaunches(updated + 40_000), 1);
  assert.equal(String((store.database.get('SELECT state FROM launches WHERE id=?', launch.id) as any).state), 'failed');
  const repaired = store.execute(owner, { op: 'team.reconcile', requestId: 'repair-inferred',
    intent: launch.intent, outcome: 'success', observedName: launch.name, observedPane: launch.pane });
  assert.equal(repaired.ok, true);
  assert.equal(String((store.database.get('SELECT state FROM launches WHERE id=?', launch.id) as any).state), 'launched');
  assert.equal(String((store.database.get('SELECT reconciled_outcome FROM creation_intents WHERE id=?', launch.intent) as any).reconciled_outcome), 'success');
});

test('a requested row left by a dead caller self-heals to failed', t => {
  const f = orgFixture(t), panes = new FakePanes(), launcher = new DeferredLaunch();
  const store = new Store(f.root, { launcher, paneProvider: panes });
  t.after(() => store.close());
  const owner = store.bind('human', 'owner');
  launcher.observing = false;
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.compose', requestId: 'create-requested', template: 'solo', size: 1,
    reason: 'pre-spawn row', launch: false,
  })).result;
  assert.ok(team.intent);
  assert.ok(team.id);
  const at = Date.now() - 40_000;
  store.database.run(
    'INSERT INTO launches(id,intent,team,agent,purpose,profile,name,pane,state,requested_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    'requested-row', team.intent, team.id, 'worker1', 'create', 'provisioned', 'requested-worker', '', 'requested', at, at);
  assert.equal(store.observeLaunches(Date.now()), 1);
  assert.equal(String((store.database.get('SELECT state FROM launches WHERE id=?', 'requested-row') as any).state), 'failed');
});

test('a definite launch failure cannot be reversed by success reconcile', t => {
  const f = orgFixture(t), panes = new FakePanes(), launcher = new DefiniteFailureLaunch();
  const store = new Store(f.root, { launcher, paneProvider: panes });
  t.after(() => store.close());
  const owner = store.bind('human', 'owner'), created = createSolo(store, owner, 'create-definite');
  const launch = created.launches![0];
  const row = store.database.get('SELECT state,failure_source FROM launches WHERE id=?', launch.id) as any;
  assert.equal(String(row.state), 'failed');
  assert.equal(String(row.failure_source), 'definite');
  assert.throws(() => store.execute(owner, { op: 'team.reconcile', requestId: 'definite-repair',
    intent: launch.intent, outcome: 'success', observedName: launch.name, observedPane: launch.pane }), { code: 'CONFLICT' });
});

test('the real launcher detaches Herdr and observes the exact pane and name', t => {
  const f = orgFixture(t);
  const profile = teamsBlueprint(realpathSync(f.root)).launchProfiles.provisioned;
  const calls: Array<{ command: string; args: string[]; detached: boolean }> = [];
  const launcher = createHerdrLauncher({
    run: args => args[0] === 'pane' && args[1] === 'get'
      ? { result: { pane: { pane_id: args[2], foreground_cwd: realpathSync(f.root), agent: null } } }
      : { result: { agents: [{ name: 'worker-1', pane_id: 'w9:p1', agent_status: 'idle' }] } },
    spawn: (command, args, options) => {
      calls.push({ command, args, detached: options.detached });
      return { on: () => {}, unref: () => {} };
    },
  });
  const input: LaunchInput = { name: 'worker-1', profileId: 'provisioned', profile, pane: 'w9:p1',
    agent: 'worker1', root: realpathSync(f.root) };
  assert.deepEqual(launcher.launch(input), { name: 'worker-1', pane: 'w9:p1', status: 'launching' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'herdr');
  assert.equal(calls[0].detached, true);
  assert.equal(calls[0].args[0], 'agent');
  assert.equal(calls[0].args[1], 'start');
  assert.deepEqual(launcher.observe!(input), { name: 'worker-1', pane: 'w9:p1', status: 'idle' });
});

test('an explicitly activated servers value reaches the launch environment', t => {
  const previous = process.env.MANIFOLD_TEST_NATS;
  delete process.env.MANIFOLD_TEST_NATS;
  t.after(() => { if (previous === undefined) delete process.env.MANIFOLD_TEST_NATS;
  else process.env.MANIFOLD_TEST_NATS = previous; });
  const f = orgFixture(t), panes = new FakePanes(), launcher = new FakeLaunch();
  const store = new Store(f.root, { launcher, paneProvider: panes, servers: 'nats://127.0.0.1:4222' });
  t.after(() => store.close());
  const created = createTeam(store, store.bind('human', 'owner'));
  assert.ok(created.launches!.every(row => row.state === 'launched'));
  assert.deepEqual(panes.calls[0], { MANIFOLD_TEST_NATS: 'nats://127.0.0.1:4222' });
});

test('an absent servers value stays absent from the launch environment', t => {
  const previous = process.env.MANIFOLD_TEST_NATS;
  delete process.env.MANIFOLD_TEST_NATS;
  t.after(() => { if (previous === undefined) delete process.env.MANIFOLD_TEST_NATS;
  else process.env.MANIFOLD_TEST_NATS = previous; });
  const f = orgFixture(t), panes = new FakePanes(), launcher = new FakeLaunch();
  const store = new Store(f.root, { launcher, paneProvider: panes });
  t.after(() => store.close());
  createTeam(store, store.bind('human', 'owner'));
  assert.equal(panes.calls[0], undefined);
});

test('a credential-bearing servers value is refused before state or launch', t => {
  const f = orgFixture(t);
  for (const value of ['nats://user:secret@127.0.0.1:4222',
    'nats://127.0.0.1:4222?token=secret', 'nats://127.0.0.1:4222/creds']) {
    assert.throws(() => new Store(f.root, { servers: value }), (error: any) =>
      error.code === 'TRANSPORT_DEGRADED' &&
      error.message === 'Use non-secret NATS endpoints without userinfo, query or fragment.');
  }
});

test('activation carries an explicit servers value to the real launch seam and absence stays absent', async t => {
  const f = orgFixture(t);
  const previous = {
    path: process.env.PATH, workspace: process.env.HERDR_WORKSPACE_ID, nats: process.env.MANIFOLD_TEST_NATS,
    log: process.env.FAKE_HERDR_LOG, cwd: process.env.FAKE_HERDR_CWD,
  };
  delete process.env.MANIFOLD_TEST_NATS;
  const bin = join(f.root, 'fake-bin'), log = join(f.root, 'fake-herdr.log'), fake = join(bin, 'herdr');
  mkdirSync(bin, { recursive: true });
  writeFileSync(fake, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    'const args = process.argv.slice(2);',
    "if (process.env.FAKE_HERDR_LOG) fs.appendFileSync(process.env.FAKE_HERDR_LOG, JSON.stringify(args) + '\\n');",
    'const emit = value => process.stdout.write(JSON.stringify(value));',
    "if (args[0] === 'tab' && args[1] === 'list') emit({ result: { tabs: [] } });",
    "else if (args[0] === 'pane' && args[1] === 'list') emit({ result: { panes: [] } });",
    "else if (args[0] === 'tab' && args[1] === 'create') emit({ result: { tab: { tab_id: 'w9:t1' }, pane: { pane_id: 'w9:p1' } } });",
    "else if (args[0] === 'pane' && args[1] === 'split') emit({ result: { tab: { tab_id: 'w9:t1' }, pane: { pane_id: 'w9:p2' } } });",
    "else if (args[0] === 'pane' && args[1] === 'get') emit({ result: { pane: { pane_id: args[2], foreground_cwd: process.env.FAKE_HERDR_CWD, agent: null } } });",
    "else if (args[0] === 'agent' && args[1] === 'start') emit({ result: { agent_started: { agent: { name: args[2], pane_id: 'w9:p1', agent_status: 'idle' } } } });",
    'else emit({ result: {} });',
  ].join('\n'));
  chmodSync(fake, 0o755);
  process.env.PATH = bin + ':' + (previous.path ?? '');
  process.env.HERDR_WORKSPACE_ID = 'w9';
  process.env.FAKE_HERDR_LOG = log;
  process.env.FAKE_HERDR_CWD = realpathSync(f.root);
  const handlers = new Map<string, (event: unknown, ctx: ExtensionToolContext) => unknown>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionToolContext) => unknown }>();
  let tool: ToolDefinition<TSchema, unknown> | undefined;
  const api = {
    registerFlag: () => {},
    getFlag: () => undefined,
    registerTool: (definition: ToolDefinition<TSchema, unknown>) => { tool = definition; },
    registerCommand: (name: string, command: { handler: (args: string, ctx: ExtensionToolContext) => unknown }) => {
      commands.set(name, command);
    },
    on: (name: string, handler: (event: unknown, ctx: ExtensionToolContext) => unknown) => {
      handlers.set(name, handler); return () => {};
    },
    sendMessage: () => {},
    sendUserMessage: () => { throw new Error('peer-as-user injection is forbidden'); },
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: f.root, mode: 'tui', isIdle: () => true, isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => 'launch-env-session' },
    ui: { setStatus: () => {}, theme: { fg: (_color: string, text: string) => text }, notify: () => {},
      onTerminalInput: () => () => {}, select: async () => undefined },
    tools: [], executeTool: async () => { throw new Error('nested tools are unavailable'); },
  } as unknown as ExtensionToolContext;
  manifold(api, { connect: stubTransport });
  assert.ok(tool);
  const activeTool = tool;
  const activate = async (servers?: string) => {
    await commands.get('manifold')!.handler('activate ' + JSON.stringify({ agentId: 'human', root: f.root,
      ...(servers ? { servers } : {}) }), ctx);
  };
  const createSolo = async (requestId: string) => {
    const response = await activeTool.execute(requestId, { op: 'team.compose', requestId, template: 'solo', size: 1,
      reason: 'activation env probe', launch: true }, undefined, undefined, ctx) as
      { details: { result: { launches?: Array<{ state: string }> } } };
    return response.details.result;
  };
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]);
  try {
    await activate('nats://127.0.0.1:1');
    const created = await createSolo('activation-env');
    assert.ok(created.launches?.length);
    assert.ok(created.launches!.every(row => row.state === 'launching' || row.state === 'launched'));
    assert.ok(calls().some(args => args[0] === 'tab' && args[1] === 'create' &&
      args.includes('MANIFOLD_TEST_NATS=nats://127.0.0.1:1')), 'explicit servers value must reach pane creation');
    writeFileSync(log, '');
    delete process.env.MANIFOLD_TEST_NATS;
    await activate();
    const absent = await createSolo('activation-absent');
    assert.ok(absent.launches?.length);
    assert.ok(absent.launches!.every(row => row.state === 'launching' || row.state === 'launched'));
    assert.ok(calls().some(args => args[0] === 'tab' && args[1] === 'create'));
    assert.equal(calls().some(args => args.some(arg => arg.startsWith('MANIFOLD_TEST_NATS='))), false,
      'absent servers value must stay absent from pane creation');
  } finally {
    const shutdown = handlers.get('session_shutdown');
    if (shutdown) await shutdown({}, ctx);
    if (previous.path === undefined) delete process.env.PATH; else process.env.PATH = previous.path;
    if (previous.workspace === undefined) delete process.env.HERDR_WORKSPACE_ID; else process.env.HERDR_WORKSPACE_ID = previous.workspace;
    if (previous.nats === undefined) delete process.env.MANIFOLD_TEST_NATS; else process.env.MANIFOLD_TEST_NATS = previous.nats;
    if (previous.log === undefined) delete process.env.FAKE_HERDR_LOG; else process.env.FAKE_HERDR_LOG = previous.log;
    if (previous.cwd === undefined) delete process.env.FAKE_HERDR_CWD; else process.env.FAKE_HERDR_CWD = previous.cwd;
  }
});
