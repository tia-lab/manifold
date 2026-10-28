import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Compile } from 'typebox/compile';
import type { TSchema } from 'typebox';
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext, ToolDefinition, TerminalInputHandler } from '@earendil-works/pi-coding-agent';
import manifold from '../src/extension.ts';
import { MessagePageSchema, RequestSchema, toolParameters } from '../src/types/protocol.ts';
import { safeError } from '../src/errors.ts';
import { connectionOptions } from '../src/transport.ts';
import { fixture, send, stubTransport } from './helpers.ts';

test('Zod-derived native JSON Schema compiles and rejects forged/unknown operations', () => {
  const validator = Compile(toolParameters as TSchema);
  assert.equal(validator.Check(send('one')), true);
  assert.equal(validator.Check({ op: 'inbox' }), true);
  assert.equal(validator.Check({ ...send('two'), sender: 'forged' }), false);
  assert.equal(validator.Check({ op: 'create' }), false);
  assert.equal('anyOf' in toolParameters, false);
  assert.equal(toolParameters.type, 'object');
  for (const example of toolParameters.examples) {
    assert.equal(validator.Check(example), true);
    assert.equal(RequestSchema.safeParse(example).success, true);
    const { op: _op, ...missingOp } = example;
    assert.equal(validator.Check(missingOp), false);
    assert.equal(RequestSchema.safeParse(missingOp).success, false);
  }
  assert.deepEqual(JSON.parse(toolParameters.examples.find(e => e.op === 'report')!.evidence!), { result: 42 });
  assert.equal(validator.Check({ op: 'history', after: '23' }), false);
  assert.equal(validator.Check({ op: 'history', after: 23 }), true);
  assert.equal(validator.Check({ op: 'org.assignments' }), true);
  assert.equal(validator.Check({ ...send('cross-op'), after: 0 }), false);
  for (const field of ['requestId', 'to', 'conversationId', 'body']) {
    const incomplete = { ...send('missing-field') } as Record<string, unknown>;
    delete incomplete[field];
    assert.equal(validator.Check(incomplete), false, `send requires ${field}`);
  }
  assert.equal(validator.Check({ op: 'ack', requestId: 'ack-one', messageId: 'one' }), true);
  assert.equal(validator.Check({ op: 'ack', messageId: 'one' }), false);
  assert.equal(validator.Check({ op: 'ack', requestId: 'ack-one' }), false);
  assert.equal(validator.Check({ op: 'report', assignment: 'one', evidence: 'result' }), false);
  for (const variant of RequestSchema.options) {
    const bare = { op: variant.shape.op.value };
    assert.equal(validator.Check(bare), variant.safeParse(bare).success, bare.op);
  }
  assert.throws(() => RequestSchema.parse({ ...send('cross-operation'), after: 0 }));
  assert.throws(() => RequestSchema.parse({ op: 'send' }));
});

test('unsafe state links and unknown existing databases are refused without reset', t => {
  const linked = fixture(t), outside = fixture(t);
  symlinkSync(outside.root, join(linked.root, '.pi/manifold/state'));
  assert.throws(linked.open, { code: 'DENIED' });
  assert.equal(existsSync(join(outside.root, 'manifold.sqlite')), false);
  const f = fixture(t);
  mkdirSync(join(f.root, '.pi/manifold/state'));
  const path = join(f.root, '.pi/manifold/state/manifold.sqlite');
  const db = new DatabaseSync(path); db.exec('CREATE TABLE retained(value TEXT); INSERT INTO retained VALUES(\'keep\')'); db.close();
  const before = readFileSync(path);
  assert.throws(f.open, { code: 'STORAGE_UNAVAILABLE' });
  assert.deepEqual(readFileSync(path), before);
});

test('endpoint diagnostics redact userinfo and storage errors never echo raw input', () => {
  const env = 'MANIFOLD_REDACTION_TEST';
  process.env[env] = 'nats://sensitive-user:sensitive-password@127.0.0.1:4222';
  try {
    assert.throws(() => connectionOptions({ serversEnv: env, auth: { mode: 'none' } }), error =>
      error instanceof Error && !error.message.includes('sensitive') && error.message.includes('non-secret'));
    assert.equal(safeError(new Error('credential-bearing raw exception')).message.includes('credential-bearing'), false);
  } finally { delete process.env[env]; }
});

test('schema validation errors name the offending fields instead of a generic message', () => {
  for (const bad of [{ op: 'send' }, { op: 'assign' }, { op: 'team.unknown', requestId: 'x', template: 'mesh' }]) {
    try { RequestSchema.parse(bad); assert.fail('expected rejection'); }
    catch (error) {
      const err = safeError(error);
      assert.equal(err.code, 'INVALID_REQUEST');
      assert.doesNotMatch(err.message, /inspect the operation schema/);
    }
  }
  try { RequestSchema.parse({ op: 'send', requestId: 'r', to: 'a', conversationId: 'c' }); assert.fail('expected rejection'); }
  catch (error) { assert.match(safeError(error).message, /body/); }
});

test('native adapter registers without startup; busy/cancelled mail uses only safe custom attention', async t => {
  const f = fixture(t);
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => unknown }>();
  const notices: Array<{ content: unknown; options: unknown }> = [];
  let tool: ToolDefinition<TSchema, unknown> | undefined;
  let input: TerminalInputHandler | undefined, idle = false;
  const statuses: Array<string | undefined> = [];
  const notifications: string[] = [], menuTitles: string[] = [];
  let cancelKey = '\u001b', menuCalls = 0;
  let failColors = false;
  const api = {
    registerFlag: () => {}, getFlag: (name: string) => name === 'manifold-agent' ? 'worker' : undefined,
    registerTool: (definition: ToolDefinition<TSchema, unknown>) => { tool = definition; },
    registerCommand: (name: string, command: { handler: (args: string, ctx: ExtensionContext) => unknown }) => commands.set(name, command),
    on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => { handlers.set(name, handler); return () => {}; },
    sendMessage: (message: { content: unknown }, options: unknown) => { notices.push({ content: message.content, options }); },
    sendUserMessage: () => { throw new Error('Peer-as-user injection is forbidden'); },
  } as unknown as ExtensionAPI;
  manifold(api, { connect: stubTransport });
  assert.equal(existsSync(join(f.root, '.pi/manifold/state')), false);
  assert.ok(tool); assert.equal(tool.name, 'manifold');
  assert.ok(tool.description.includes(JSON.stringify(toolParameters.examples)));
  const sender = f.open(), a = sender.bind('human', 'sender');
  sender.execute(a, send('native', 'worker', 'PRIVATE_PEER_BODY_NOT_A_HUMAN_MESSAGE'));
  const ctx = {
    cwd: f.root, mode: 'tui', isIdle: () => idle, isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => 'receiver' },
    ui: { setStatus: (_key: string, value: string | undefined) => { statuses.push(value); },
      theme: { fg: (_color: string, text: string) => { if (failColors) throw new Error('test color failure'); return text; } },
      notify: (text: string) => { notifications.push(text); },
      select: async (title: string, _options: string[], opts: { signal: AbortSignal }) => {
        menuTitles.push(title); menuCalls++;
        if (!input) return undefined;
        if (cancelKey !== '\u001b' && title.includes('Project:')) return 'Peers and routes';
        const result = input!(cancelKey);
        if (cancelKey !== '\u001b') { assert.deepEqual(result, { consume: true }); assert.equal(opts.signal.aborted, true); }
        return undefined;
      },
      onTerminalInput: (handler: TerminalInputHandler) => { input = handler; return () => { input = undefined; }; } },
    // Host SDK drift: tool.execute now takes ExtensionToolContext; nested tools are unused here.
    tools: [],
    executeTool: async () => { throw new Error('nested tools are unavailable in this fake context'); },
  } as unknown as ExtensionToolContext;
  const dispatch = (event: string, data: unknown = {}) => handlers.get(event)!(data, ctx);
  try {
    await dispatch('session_start');
    assert.equal(notices.length, 0);
    await dispatch('session_shutdown');
    await commands.get('manifold')!.handler('activate ' + JSON.stringify({ agentId: 'worker', root: f.root }), ctx);
    assert.equal(notices.length, 0);
    assert.ok(commands.has('manifold'));
    await commands.get('manifold')!.handler('inspect', ctx);
    assert.match(JSON.stringify(await tool.execute('status', { op: 'status' }, undefined, undefined, ctx)), /"paused":false/);
    assert.ok(statuses.some(text => text?.includes('worker · 1 pending')));
    for (const key of ['\u0003', '\u001b[99;5u']) {
      cancelKey = key; menuCalls = 0;
      await commands.get('manifold')!.handler('inspect', ctx);
      assert.equal(menuCalls, 2, 'Ctrl-C must exit from peers without reopening overview');
      assert.match(JSON.stringify(await tool.execute('status', { op: 'status' }, undefined, undefined, ctx)), /"paused":false/);
    }
    cancelKey = '\u001b';
    // Escape must not pause (BUG-R); use the only explicit pause, then resume to deliver.
    input!('\u001b');
    await commands.get('manifold')!.handler('pause', ctx);
    idle = true; await dispatch('agent_settled');
    assert.equal(notices.length, 0);
    await commands.get('manifold')!.handler('resume', ctx);
    assert.equal(notices.length, 1);
    assert.match(String(notices[0].content), /1 pending from human/);
    assert.equal(String(notices[0].content).includes('PRIVATE_PEER_BODY'), false);
    assert.deepEqual(notices[0].options, { triggerTurn: true, deliverAs: 'followUp' });
    const result = await tool.execute('read', { op: 'inbox' }, undefined, undefined, ctx);
    assert.match(JSON.stringify(result), /PRIVATE_PEER_BODY_NOT_A_HUMAN_MESSAGE/);
    await dispatch('agent_settled'); assert.equal(notices.length, 1);
    // Aborted cancellation may suppress the queued notice, but must not pause attention.
    await dispatch('agent_end', { messages: [{ role: 'assistant', stopReason: 'aborted' }] });
    const status = await tool.execute('status', { op: 'status' }, undefined, undefined, ctx);
    // Keep the decision explicit: an aborted turn must not mute attention (BUG-R); only /manifold pause may.
    assert.match(JSON.stringify(status), /"paused":false/);
    failColors = true;
    const ack = await tool.execute('ack-with-broken-footer', { op: 'ack', requestId: 'color-failure-ack',
      messageId: MessagePageSchema.parse(result.details).items[0].id }, undefined, undefined, ctx);
    assert.match(JSON.stringify(ack), /"accepted":true/);
    failColors = false;
    f.limits.maxActiveAttempts = 1; f.save();
    await commands.get('manifold')!.handler('', ctx);
    assert.match(menuTitles.at(-1)!, /STALE_POLICY/);
    assert.match(statuses.at(-1)!, /○ Manifold · STALE_POLICY/);
  } finally { await dispatch('session_shutdown'); await dispatch('session_shutdown'); }
  assert.equal(input, undefined);
  assert.equal(statuses.at(-1), undefined);
  await commands.get('manifold')!.handler('', ctx);
  assert.match(menuTitles.at(-1)!, /Inactive/);
  await commands.get('manifold')!.handler('', { ...ctx, mode: 'rpc' });
  assert.match(notifications.at(-1)!, /requires TUI/);
  assert.equal(sender.database.get('SELECT COUNT(*) AS n FROM attempts WHERE agent=? AND ended_at IS NULL', 'worker')!.n, 0);
});

test('invalid manifest is rejected without creating state', t => {
  const f = fixture(t);
  writeFileSync(join(f.root, '.pi/manifold/project.json'), '{"format":999}');
  assert.throws(f.open); assert.equal(existsSync(join(f.root, '.pi/manifold/state')), false);
});
