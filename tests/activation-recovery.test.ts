import test from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { TSchema } from 'typebox';
import manifold from '../src/extension.ts';
import { ManifoldError } from '../src/errors.ts';
import { Database } from '../src/storage/database.ts';
import { loadActiveConfiguration } from '../src/loader/index.ts';
import { Compile } from 'typebox/compile';
import { RequestSchema, toolParameters } from '../src/types/protocol.ts';
import { fixture, send, stubTransport } from './helpers.ts';

// BUG-1 regression: a database whose version/project/root does not match the running
// binary must fail closed without reset, stay diagnosable, self-heal once repaired,
// and never lock activation permanently once a stale attempt is released.
const state = (root: string) => join(root, '.pi/manifold/state/manifold.sqlite');

function mutate(root: string, sql: string, ...args: Array<string | number>): void {
  const database = new DatabaseSync(state(root));
  try { database.prepare(sql).run(...args); } finally { database.close(); }
}
function rows(root: string, sql: string): Array<Record<string, unknown>> {
  const database = new DatabaseSync(state(root), { readOnly: true });
  try { return database.prepare(sql).all() as Array<Record<string, unknown>>; } finally { database.close(); }
}
const storedMessages = (root: string) => rows(root, 'SELECT * FROM messages ORDER BY seq');
const liveAttempts = (root: string) => rows(root, 'SELECT id,agent FROM attempts WHERE ended_at IS NULL');
const auditRows = (root: string) => rows(root, 'SELECT * FROM releases ORDER BY at');

function refusalOf(work: () => unknown): { code: string; message: string } {
  try { work(); } catch (error) {
    const safe = error as { code?: string; message?: string };
    return { code: String(safe.code), message: String(safe.message) };
  }
  throw new Error('expected the operation to be refused');
}

// One real extension instance bound to a fake host, as in tests/boundaries.test.ts.
function instance(connect: typeof stubTransport = stubTransport) {
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => unknown }>();
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  let tool: ToolDefinition<TSchema, unknown> | undefined;
  const api = {
    registerFlag: () => {}, getFlag: () => undefined,
    registerTool: (definition: ToolDefinition<TSchema, unknown>) => { tool = definition; },
    registerCommand: (name: string, command: { handler: (args: string, ctx: ExtensionContext) => unknown }) =>
      commands.set(name, command),
    on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => {
      handlers.set(name, handler); return () => {};
    },
    sendMessage: () => {}, sendUserMessage: () => {},
  };
  // SAFETY: the fake provides every ExtensionAPI member this extension registers or calls.
  manifold(api as unknown as ExtensionAPI, { connect });
  return {
    activate: async (agent: string, root: string, ctx: ExtensionContext): Promise<void> => {
      await commands.get('manifold')!.handler('activate ' + JSON.stringify({ agentId: agent, root }), ctx);
    },
    command: async (name: string, args: string, ctx: ExtensionContext): Promise<unknown> =>
      commands.get(name)!.handler(args, ctx),
    op: async (input: unknown, ctx: ExtensionContext): Promise<unknown> =>
      tool!.execute('probe', input, undefined, undefined, ctx as never),
    shutdown: async (ctx: ExtensionContext): Promise<unknown> => handlers.get('session_shutdown')!(undefined, ctx),
  };
}
function context(root: string, session = 'activation-test', notices: string[] = []): ExtensionContext {
  const fake = {
    cwd: root, mode: 'rpc', isIdle: () => true, isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => session },
    ui: { setStatus: () => {}, theme: { fg: (_color: string, text: string) => text },
      notify: (text: string) => { notices.push(text); }, onTerminalInput: () => () => {} },
  };
  // SAFETY: the extension reads only cwd/mode/isIdle/isProjectTrusted/sessionManager/ui.
  return fake as unknown as ExtensionContext;
}

test('version, project and root mismatches name the difference and recover once corrected', t => {
  const f = fixture(t);
  const store = f.open();
  const binding = store.bind('human', 'mismatch');
  store.execute(binding, send('retained', 'worker', 'RETAINED_BODY'));
  store.release(binding);
  store.close();
  const before = storedMessages(f.root);
  assert.equal(before.length, 1);

  // Stored version older than the running binary (a pre-upgrade binary wrote this row).
  mutate(f.root, 'UPDATE metadata SET version=1');
  const version = refusalOf(() => new Database(f.root, f.manifest.projectId, loadActiveConfiguration(f.root).policyDigest, loadActiveConfiguration(f.root).limitsDigest));
  assert.equal(version.code, 'STORAGE_UNAVAILABLE');
  assert.match(version.message, /stored version 1 versus running 5/);
  mutate(f.root, 'UPDATE metadata SET version=5');

  // Foreign project and foreign root name their own difference, same refusal class.
  mutate(f.root, 'UPDATE metadata SET project=?', 'experiment_foreign');
  const project = refusalOf(() => f.open());
  assert.equal(project.code, 'STORAGE_UNAVAILABLE');
  assert.match(project.message, /stored project experiment_foreign versus running /);
  mutate(f.root, 'UPDATE metadata SET project=?', f.manifest.projectId);

  mutate(f.root, 'UPDATE metadata SET root=?', '/media/Development/AI/manifold/.dev/test-4/root');
  const foreignRoot = refusalOf(() => f.open());
  assert.equal(foreignRoot.code, 'STORAGE_UNAVAILABLE');
  assert.match(foreignRoot.message, /stored root .*test-4.* versus running /);
  mutate(f.root, 'UPDATE metadata SET root=?', realpathSync(f.root));

  assert.deepEqual(storedMessages(f.root), before, 'refusals must never drop retained history');
  const recovered = f.open();
  const rebind = recovered.bind('human', 'mismatch-2');
  assert.equal(recovered.execute(rebind, { op: 'status' }).ok, true);
  recovered.release(rebind);
});

test('a cached activation failure is diagnosable and one bounded retry self-heals it', t => {
  const f = fixture(t);
  const root = context(f.root);
  const manifoldInstance = instance();
  return (async () => {
    await manifoldInstance.activate('human', f.root, root);
    assert.match(JSON.stringify(await manifoldInstance.op({ op: 'status' }, root)), /"ok":true/);

    mutate(f.root, 'UPDATE metadata SET root=?', '/media/Development/AI/manifold/.dev/test-4/root');
    await assert.rejects(manifoldInstance.activate('human', f.root, root),
      { code: 'STORAGE_UNAVAILABLE', message: /stored root .* versus running / });

    // Read-only diagnosis stays available; state changes stay refused.
    const diagnostic = await manifoldInstance.op({ op: 'status' }, root) as
      { details: { ok: boolean; active: boolean; code: string; message: string } };
    assert.deepEqual({ ok: diagnostic.details.ok, active: diagnostic.details.active }, { ok: false, active: false });
    assert.equal(diagnostic.details.code, 'STORAGE_UNAVAILABLE');
    assert.match(diagnostic.details.message, /stored root .* versus running /);
    await assert.rejects(manifoldInstance.op({ op: 'inbox' }, root), { code: 'STORAGE_UNAVAILABLE' });
    assert.deepEqual(liveAttempts(f.root), [], 'a failed activation must not leave a live attempt');

    // Repairing the cause lets the next call's single retry self-heal without /manifold activate.
    mutate(f.root, 'UPDATE metadata SET root=?', realpathSync(f.root));
    assert.match(JSON.stringify(await manifoldInstance.op({ op: 'inbox' }, root)), /"ok":true/);
    assert.match(JSON.stringify(await manifoldInstance.op({ op: 'status' }, root)), /"ok":true/);
    assert.equal(liveAttempts(f.root).length, 1);
    await manifoldInstance.shutdown(root);
  })();
});

test('manifold-release reconciles one crashed attempt, audits it and is idempotent', t => {
  const f = fixture(t);
  f.manifest.agents.push({ id: 'spare', role: 'worker', team: 'main' });
  f.save();
  const crashedStore = f.open();
  const crashed = crashedStore.bind('worker', 'worker-session');
  crashedStore.close(); // killed session: the handle is gone, ended_at stays NULL

  const notices: string[] = [];
  const root = context(f.root, 'operator-session', notices);
  const manifoldInstance = instance();
  return (async () => {
    await manifoldInstance.activate('human', f.root, root);
    await manifoldInstance.command('manifold', 'release worker', root);
    // Exactly that agent's attempt ended; the operator's own binding is untouched.
    assert.deepEqual(liveAttempts(f.root).map(row => row.agent), ['human']);
    const released = auditRows(f.root);
    assert.equal(released.length, 1);
    assert.deepEqual({ agent: released[0].agent, attempt: released[0].attempt, released_by: released[0].released_by },
      { agent: 'worker', attempt: crashed.attemptId, released_by: 'operator' });
    assert.match(notices.at(-1)!, /Released worker attempt/);

    // Idempotent: the second release returns the original result and appends nothing.
    await manifoldInstance.command('manifold', 'release worker', root);
    const again = auditRows(f.root);
    assert.equal(again.length, 1, 'the audit append is not repeated');
    assert.deepEqual({ attempt: again[0].attempt, request_id: again[0].request_id, at: again[0].at },
      { attempt: released[0].attempt, request_id: released[0].request_id, at: released[0].at });
    assert.match(notices.at(-1)!, /already released/);

    // The reconciled agent can bind again; release only ever decreased the active count.
    const repaired = f.open();
    const rebind = repaired.bind('worker', 'worker-2');
    repaired.release(rebind);
    repaired.close();

    await assert.rejects(manifoldInstance.command('manifold', 'release human', root),
      { code: 'DENIED', message: /currently bound agent/ });
    await assert.rejects(manifoldInstance.command('manifold', 'release ghost', root),
      { code: 'DENIED', message: /not a project member/ });
    await assert.rejects(manifoldInstance.command('manifold', 'release spare', root),
      { code: 'STALE_ATTEMPT', message: /No live attempt/ });

    await manifoldInstance.shutdown(root);
  })();
});

test('release stays an operator command: never a tool operation', async t => {
  const f = fixture(t);
  const root = context(f.root);
  const manifoldInstance = instance();
  await manifoldInstance.activate('human', f.root, root);
  try {
    assert.equal(RequestSchema.safeParse({ op: 'release', agentId: 'worker' }).success, false);
    assert.equal(RequestSchema.safeParse({ op: 'release', requestId: 'x', agentId: 'worker' }).success, false);
    const validator = Compile(toolParameters as TSchema);
    assert.equal(validator.Check({ op: 'release', agentId: 'worker' }), false);
    assert.equal(validator.Check({ op: 'status' }), true);
    await assert.rejects(manifoldInstance.op({ op: 'release', agentId: 'worker' }, root),
      { code: 'INVALID_REQUEST' });
    assert.deepEqual(auditRows(f.root), [], 'a tool call can never write a release audit row');
  } finally { await manifoldInstance.shutdown(root); }
});

test('a refused broker preflight activates nothing and writes no attempt', async t => {
  const f = fixture(t);
  const failing = async () => { throw new ManifoldError('TRANSPORT_DEGRADED', 'NATS broker unreachable at the configured endpoints'); };
  const manifoldInstance = instance(failing as typeof stubTransport);
  const ctx = context(f.root, 'broker-refused');
  await assert.rejects(manifoldInstance.activate('human', f.root, ctx),
    { code: 'TRANSPORT_DEGRADED' });
  assert.equal(rows(f.root, 'SELECT COUNT(*) AS n FROM attempts')[0].n, 0);
  assert.deepEqual(liveAttempts(f.root), []);
});

test('whoami carries the binding and transport; other ops do not', async t => {
  const f = fixture(t);
  const manifoldInstance = instance();
  const ctx = context(f.root, 'whoami-shape');
  await manifoldInstance.activate('human', f.root, ctx);
  const who = await manifoldInstance.op({ op: 'whoami' }, ctx) as
    { details: { agent: string; binding?: { agentId: string; attemptId: string }; transport?: string } };
  assert.equal(who.details.agent, 'human');
  assert.equal(who.details.binding?.agentId, 'human');
  assert.equal(typeof who.details.binding?.attemptId, 'string');
  assert.equal(typeof who.details.transport, 'string');
  // `status` already exposes the binding (Store-level); `org.status` does not.
  const org = await manifoldInstance.op({ op: 'org.status' }, ctx) as { details: Record<string, unknown> };
  assert.equal(org.details.binding, undefined);
  await manifoldInstance.shutdown(ctx);
});
