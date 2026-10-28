import test from 'node:test';
import assert from 'node:assert/strict';
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { TSchema } from 'typebox';
import manifold from '../src/extension.ts';
import { Attention } from '../src/sessions.ts';
import { footerStatus } from '../src/inspector.ts';
import type { Status } from '../src/types/protocol.ts';
import { fixture, stubTransport } from './helpers.ts';

// BUG-R regression: turn cancellation is not an attention decision. Escape and
// Ctrl-C previously called attention.pause() plus watchdog.pause() from the terminal
// input hook, so any cancelled turn silently deafened the agent until an operator
// ran /manifold resume. Observed live: the lead missed a member report because an
// interrupted program had paused attention. Operator pause is explicit; a notice
// retry is a separate transient state and must never be conflated with it.
function instance() {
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
  manifold(api as unknown as ExtensionAPI, { connect: stubTransport });
  return {
    activate: async (agent: string, root: string, ctx: ExtensionContext): Promise<void> => {
      await commands.get('manifold')!.handler('activate ' + JSON.stringify({ agentId: agent, root }), ctx);
    },
    command: async (name: string, args: string, ctx: ExtensionContext): Promise<unknown> =>
      commands.get(name)!.handler(args, ctx),
    op: async (input: unknown, ctx: ExtensionContext): Promise<unknown> =>
      tool!.execute('probe', input, undefined, undefined, ctx as never),
    dispatch: async (name: string, event: unknown, ctx: ExtensionContext): Promise<void> => {
      await handlers.get(name)?.(event, ctx);
    },
  };
}

function tuiContext(root: string): { ctx: ExtensionContext; press: (data: string) => void } {
  let handler: ((data: string) => unknown) | undefined;
  const fake = {
    cwd: root, mode: 'tui', isIdle: () => true, isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => 'keypress-test' },
    ui: {
      setStatus: () => {}, theme: { fg: (_color: string, text: string) => text },
      notify: () => {},
      onTerminalInput: (fn: (data: string) => unknown) => { handler = fn; return () => {}; },
    },
  };
  // SAFETY: the extension reads only cwd/mode/isIdle/isProjectTrusted/sessionManager/ui.
  return {
    ctx: fake as unknown as ExtensionContext,
    press: (data: string) => { assert.ok(handler, 'terminal input hook was never registered'); handler!(data); },
  };
}

const attentionOf = (status: unknown) =>
  (status as { details?: { attention?: { paused: boolean; pausedReason?: string | null } } }).details?.attention
  ?? (status as { attention?: { paused: boolean; pausedReason?: string | null } }).attention;
const watchdogOf = (status: unknown) =>
  (status as { details?: { watchdog?: { paused: boolean } } }).details?.watchdog
  ?? (status as { watchdog?: { paused: boolean } }).watchdog;

test('Escape and Ctrl-C cancel a turn without pausing attention or the watchdog', async t => {
  const f = fixture(t);
  const extension = instance();
  const { ctx, press } = tuiContext(f.root);
  await extension.activate('human', f.root, ctx);

  const before = await extension.op({ op: 'status' }, ctx);
  assert.equal(attentionOf(before)?.paused, false);
  assert.equal(watchdogOf(before)?.paused, false);

  // Repeated cancellation keys, exactly what an interrupted turn sends.
  for (let i = 0; i < 5; i++) { press('\u001b'); press('\u0003'); }
  // Normal turn cancellation ends the agent with stopReason 'aborted' too.
  await extension.dispatch('agent_end', { messages: [{ role: 'assistant', stopReason: 'aborted' }] }, ctx);

  const after = await extension.op({ op: 'status' }, ctx);
  assert.equal(attentionOf(after)?.paused, false, 'cancellation keys must not pause attention');
  assert.equal(attentionOf(after)?.pausedReason ?? null, null);
  assert.equal(watchdogOf(after)?.paused, false, 'cancellation keys must not pause the watchdog');

  // Operator pause is explicit and resume clears it; no other path sets operator pause.
  await extension.command('manifold', 'pause', ctx);
  const paused = await extension.op({ op: 'status' }, ctx);
  assert.equal(attentionOf(paused)?.paused, true);
  assert.equal(attentionOf(paused)?.pausedReason, 'operator');

  await extension.command('manifold', 'resume', ctx);
  const resumed = await extension.op({ op: 'status' }, ctx);
  assert.equal(attentionOf(resumed)?.paused, false);
  assert.equal(watchdogOf(resumed)?.paused, false);
});

test('an undelivered revision is announced at settle instead of being swallowed by cancellation', () => {
  let idle = true;
  const notices: number[] = [];
  const a = new Attention({ isIdle: () => idle, notice: n => notices.push(n), status: () => {} });
  a.observe(1);
  assert.deepEqual(notices, [1]);
  idle = false; a.observe(2);
  assert.equal(a.state.pendingRevision, 2);
  assert.equal(a.state.announcedRevision, 1);
  a.cancelTurn();
  assert.equal(a.state.announcedRevision, 1, 'cancellation must not mark an undelivered revision announced');
  assert.equal(a.state.paused, false);
  idle = true; a.flush();
  assert.deepEqual(notices, [1, 2]);
  assert.equal(a.state.announcedRevision, 2);
});

test('a failed notice is still retried after cancellation and an agent_settled flush', () => {
  let now = 0, fail = true, retry: (() => void) | undefined;
  const notices: number[] = [];
  const a = new Attention({
    isIdle: () => true,
    notice: n => { if (fail) throw new Error('notice failure'); notices.push(n); },
    status: () => {},
  }, { clock: () => now, after: (_ms, run) => { retry = run; return () => { retry = undefined; }; } });
  a.observe(1);
  assert.equal(a.state.pausedReason, 'notice-failure');
  assert.equal(a.state.retryAttempt, 1);
  a.cancelTurn();
  assert.equal(a.state.pausedReason, 'notice-failure');
  assert.equal(a.state.retryAttempt, 1);
  a.flush(); // agent_settled does exactly this
  assert.equal(a.state.pausedReason, 'notice-failure');
  assert.equal(a.state.retryAttempt, 1);
  assert.deepEqual(notices, []);
  fail = false; now += 1000; retry!();
  assert.deepEqual(notices, [1]);
  assert.equal(a.state.paused, false);
  assert.equal(a.state.announcedRevision, 1);
  a.stop();
});

test('footer distinguishes operator pause from a transient notice retry', () => {
  const status = { binding: { agentId: 'eng-1' }, pending: 0 } as unknown as Status;
  const theme = { fg: (_color: string, text: string) => text };
  const base = { pendingRevision: 1, announcedRevision: 0, stopped: false, nextRetryAt: null, lastError: null };
  const operator = footerStatus(status, 'connected', { ...base, paused: true, pausedReason: 'operator', retryAttempt: 0 }, theme);
  assert.match(operator, /· paused/);
  assert.doesNotMatch(operator, /notice retry/);
  assert.match(footerStatus(status, 'connected', { ...base, paused: true, pausedReason: 'notice-failure', retryAttempt: 1 }, theme), /· notice retry/);
});
