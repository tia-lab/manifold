import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import manifold from '../src/extension.ts';
import { Store } from '../src/storage/store.ts';
import { OrgMutationEnvelopeSchema } from '../src/types/protocol.ts';
import type { LaunchInput, Launcher, PaneProvider } from '../src/types/org.ts';
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { TSchema } from 'typebox';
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
      solo: {
        memberSlots: [{ role: 'worker', count: 1 }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 1, maxMembers: 1, maxConcurrentAssignments: 1 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'owner' },
      },
    },
    taskKinds: { implement: { template: 'pipeline' } },
    caps: { maxTeams: 4, maxMembersPerTeam: 3, maxActiveAssignments: 4, maxClaimsPerAssignment: 4, meshMaxRounds: 2 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true, mayCreateTeam: ['pipeline', 'solo'],
        mayScaleTeam: true, mayRetireTeam: true, mayProposeTemplate: true },
      lead: { mayAssign: true, mayDispatch: false, mayCreateTeam: [], mayScaleTeam: false,
        mayRetireTeam: false, mayProposeTemplate: false },
      worker: { mayAssign: false, mayDispatch: false, mayCreateTeam: [], mayScaleTeam: false,
        mayRetireTeam: false, mayProposeTemplate: false },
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
  f.manifest.teams = true; f.save();
  writeFileSync(join(f.root, '.pi/manifold/teams.json'), JSON.stringify(teamsBlueprint(realpathSync(f.root))));
  return f;
}

const roster = [{ agent: 'lead1', role: 'lead', profile: 'provisioned' },
  { agent: 'worker1', role: 'worker', profile: 'provisioned' }];

class FakePanes implements PaneProvider {
  calls: Array<Readonly<Record<string, string>> | undefined> = [];
  provide(_team: string, _label: string, options?: { env?: Readonly<Record<string, string>> }) {
    this.calls.push(options?.env);
    return { pane: 'w9:p' + (90 + this.calls.length), tab: 'w9:t90' };
  }
  renameTab() {}
}
class FakeLaunch implements Launcher {
  launch(input: LaunchInput) {
    return { name: input.name, pane: input.pane ?? input.profile.pane ?? '', status: 'idle' };
  }
}

function createTeam(store: Store, owner: ReturnType<Store['bind']>) {
  return OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.create', requestId: 'create-env', template: 'pipeline', members: roster,
    reason: 'launch environment probe', launch: true,
  })).result;
}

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
  manifold(api);
  assert.ok(tool);
  const activeTool = tool;
  const activate = async (servers?: string) => {
    await commands.get('manifold-activate')!.handler(JSON.stringify({ agentId: 'human', root: f.root,
      ...(servers ? { servers } : {}) }), ctx);
  };
  const createSolo = async (requestId: string) => {
    const response = await activeTool.execute(requestId, { op: 'team.create', requestId, template: 'solo',
      members: [{ agent: 'worker1', role: 'worker', profile: 'provisioned' }],
      reason: 'activation env probe', launch: true }, undefined, undefined, ctx) as
      { details: { result: { launches?: Array<{ state: string }> } } };
    return response.details.result;
  };
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]);
  try {
    await activate('nats://127.0.0.1:1');
    const created = await createSolo('activation-env');
    assert.ok(created.launches?.every(row => row.state === 'launched'));
    assert.ok(calls().some(args => args[0] === 'tab' && args[1] === 'create' &&
      args.includes('MANIFOLD_TEST_NATS=nats://127.0.0.1:1')), 'explicit servers value must reach pane creation');
    writeFileSync(log, '');
    delete process.env.MANIFOLD_TEST_NATS;
    await activate();
    const absent = await createSolo('activation-absent');
    assert.ok(absent.launches?.every(row => row.state === 'launched'));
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
