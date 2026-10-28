import test from 'node:test';
import assert from 'node:assert/strict';
import { Attention } from '../src/sessions.ts';
import manifold from '../src/extension.ts';
import { footerStatus } from '../src/inspector.ts';
import { Store } from '../src/storage/store.ts';
import { WatchdogPump } from '../src/watchdog.ts';
import type { WatchdogBatch } from '../src/watchdog.ts';
import type { Expectation } from '../src/types/org.ts';
import { fixture, stubTransport } from './helpers.ts';
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { TSchema } from 'typebox';

test('attention retries a transient notice failure and keeps operator pause explicit', () => {
  let now = 1000, fail = true, retry: (() => void) | undefined, delay = 0;
  const notices: number[] = [];
  const a = new Attention({
    isIdle: () => true,
    notice: revision => { if (fail) throw new Error('transient notice failure'); notices.push(revision); },
    status: () => {},
  }, { clock: () => now, after: (ms, run) => { delay = ms; retry = run; return () => { retry = undefined; }; } });
  a.observe(1);
  assert.equal(a.state.paused, true);
  assert.equal(a.state.pausedReason, 'notice-failure');
  assert.equal(a.state.retryAttempt, 1);
  assert.equal(delay, 1000);
  fail = false; now += delay; const run = retry!; run();
  assert.deepEqual(notices, [1]);
  assert.equal(a.state.paused, false);
  assert.equal(a.state.announcedRevision, 1);
  assert.equal(a.state.retryAttempt, 0);
  a.observe(2); a.pause(); a.observe(3);
  assert.equal(a.state.paused, true);
  assert.equal(a.state.pausedReason, 'operator');
  assert.deepEqual(notices, [1, 2]);
  a.resume();
  assert.deepEqual(notices, [1, 2, 3]);
});

test('watchdog retries a transient notice failure, preserves pause and surfaces storage errors', () => {
  let now = 0, idle = true, fail = true, readFails = false;
  const diagnostics: string[] = [];
  const notices: Expectation[][] = [];
  let events: Expectation[] = [{ id: 'one', owner: 'lead', assignment: 'a1', awaitedPhase: 'reported',
    deadline: 100, state: 'fulfilled', createdAt: 0, resolvedAt: 1 }];
  const pump = new WatchdogPump(
    { watch: () => { if (readFails) throw new Error('read failed'); return events; } },
    current => { if (fail) throw new Error('notice failed'); notices.push(current); },
    { clock: () => now, isIdle: () => idle,
      diagnostic: error => diagnostics.push(error instanceof Error ? error.message : String(error)) });
  pump.tick();
  assert.equal(notices.length, 0);
  assert.equal(pump.state.retryAttempt, 1);
  assert.match(pump.state.lastError!, /STORAGE_UNAVAILABLE/);
  assert.doesNotMatch(pump.state.lastError!, /notice failed|at /);
  fail = false; now += 1000; pump.tick();
  assert.equal(notices.length, 1);
  assert.equal(pump.state.retryAttempt, 0);
  events = [{ ...events[0], id: 'two' }];
  pump.pause(); pump.tick(); assert.equal(notices.length, 1);
  pump.resume(); assert.equal(notices.length, 2);
  readFails = true; now += 1000; pump.tick();
  assert.equal(pump.state.lastError, null);
  assert.ok(pump.state.readError);
  assert.match(pump.state.readError!, /STORAGE_UNAVAILABLE/);
  assert.doesNotMatch(pump.state.readError!, /read failed|at /);
  assert.deepEqual(diagnostics, ['notice failed', 'read failed']);
  readFails = false; pump.tick();
  assert.equal(pump.state.readError, null);
});

test('watchdog read and retry state are visible in footer text', () => {
  const status = { binding: { agentId: 'worker' }, pending: 0 } as any;
  const theme = { fg: (_color: string, text: string) => text };
  const base = { paused: false, retryAttempt: 0, nextRetryAt: null, lastError: null, readError: null, pendingAcks: 0 };
  assert.equal(footerStatus(status, 'connected', undefined, theme, base), '● Manifold · worker · 0 pending');
  const readState = { ...base, readError: 'STORAGE_UNAVAILABLE: Storage operation failed; inspect durable receipts before retrying.' };
  const readFooter = footerStatus(status, 'connected', undefined, theme, readState);
  assert.match(readFooter, /watchdog read error/);
  assert.equal(readFooter.includes('Storage operation'), false);
  const retryState = { ...base, retryAttempt: 1,
    lastError: 'STORAGE_UNAVAILABLE: Storage operation failed; inspect durable receipts before retrying.' };
  assert.match(footerStatus(status, 'connected', undefined, theme, retryState), /watchdog retry/);
});

test('watchdog announces the current state when a fact changes during backoff', () => {
  let now = 0, sourceCalls = 0;
  const escalated: Expectation = { id: 'changing', owner: 'lead', assignment: 'a1', awaitedPhase: 'reported',
    deadline: 100, state: 'escalated', createdAt: 0, resolvedAt: null };
  const fulfilled: Expectation = { ...escalated, state: 'fulfilled', resolvedAt: 0 };
  const notices: Expectation[][] = [];
  const pump = new WatchdogPump({
    watch: () => { sourceCalls += 1; return sourceCalls === 1 ? [escalated] : [fulfilled]; },
  }, events => {
    if (sourceCalls === 1) throw new Error('temporary notice failure');
    notices.push(events);
  }, { clock: () => now, diagnostic: () => {} });
  pump.tick();
  now += 1000;
  pump.tick();
  assert.equal(notices.length, 1);
  assert.equal(notices[0].length, 1);
  assert.equal(notices[0][0].state, 'fulfilled');
});

test('watchdog retains at most one pending acknowledge across repeated failures', () => {
  let now = 0, acks = 0;
  const event: Expectation = { id: 'acked', owner: 'lead', assignment: 'a2', awaitedPhase: 'reported',
    deadline: 100, state: 'escalated', createdAt: 0, resolvedAt: null };
  const batch: WatchdogBatch = [event];
  batch.acknowledge = () => { acks += 1; throw new Error('ack write failed'); };
  const notices: Expectation[][] = [];
  const pump = new WatchdogPump({ watch: () => batch }, events => notices.push(events),
    { clock: () => now, diagnostic: () => {} });
  for (let index = 0; index < 20; index++) { pump.tick(); now += 30000; }
  assert.equal(notices.length, 1);
  assert.equal(pump.state.pendingAcks, 1);
  assert.equal(acks, 20);
});

test('watchdog read failures are visible in the real status result and footer and clear on recovery', async t => {
  const f = fixture(t);
  const handlers = new Map<string, (event: unknown, ctx: ExtensionToolContext) => unknown>();
  let tool: ToolDefinition<TSchema, unknown> | undefined;
  const statuses: Array<string | undefined> = [];
  const api = {
    registerFlag: () => {},
    getFlag: (name: string) => name === 'manifold-agent' ? 'worker' : undefined,
    registerTool: (definition: ToolDefinition<TSchema, unknown>) => { tool = definition; },
    registerCommand: () => {},
    on: (name: string, handler: (event: unknown, ctx: ExtensionToolContext) => unknown) => {
      handlers.set(name, handler); return () => {};
    },
    sendMessage: () => {},
    sendUserMessage: () => { throw new Error('peer-as-user injection is forbidden'); },
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: f.root, mode: 'tui', isIdle: () => true, isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => 'watchdog-status-session' },
    ui: {
      setStatus: (_key: string, value: string | undefined) => { statuses.push(value); },
      theme: { fg: (_color: string, text: string) => text },
      notify: () => {},
      onTerminalInput: () => () => {},
      select: async () => undefined,
    },
    tools: [],
    executeTool: async () => { throw new Error('nested tools are unavailable'); },
  } as unknown as ExtensionToolContext;
  manifold(api, { connect: stubTransport });
  assert.ok(tool);
  const original = Store.prototype.watchdog;
  const originalConsoleError = console.error;
  let failWatchdog = true;
  console.error = () => {};
  (Store.prototype as any).watchdog = function (this: Store, ...args: any[]) {
    if (failWatchdog) throw new Error('watchdog read failed');
    return (original as any).apply(this, args);
  };
  const dispatch = async (event: string, data: unknown = {}) => {
    const handler = handlers.get(event);
    assert.ok(handler);
    return handler(data, ctx);
  };
  try {
    await dispatch('session_start');
    const failed = await tool.execute('status', { op: 'status' }, undefined, undefined, ctx) as
      { details: { watchdog: { readError: string | null } } };
    assert.ok(failed.details.watchdog.readError);
    assert.match(failed.details.watchdog.readError, /STORAGE_UNAVAILABLE/);
    assert.doesNotMatch(JSON.stringify(failed.details.watchdog), /watchdog read failed|at /);
    assert.ok(statuses.some(text => text?.includes('watchdog read error')));
    failWatchdog = false;
    await dispatch('agent_settled');
    const recovered = await tool.execute('status', { op: 'status' }, undefined, undefined, ctx) as
      { details: { watchdog: { readError: string | null } } };
    assert.equal(recovered.details.watchdog.readError, null);
    assert.equal(statuses.at(-1)?.includes('watchdog read error'), false);
  } finally {
    Store.prototype.watchdog = original;
    console.error = originalConsoleError;
    await dispatch('session_shutdown');
  }
});
