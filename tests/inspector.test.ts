import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { visibleWidth } from '@earendil-works/pi-tui';
import { footerStatus, inspect, plainText } from '../src/inspector.ts';
import { MessagePageSchema, PeerPageSchema, StatusSchema, RequestSchema } from '../src/types/protocol.ts';
import { NotificationPump } from '../src/transport.ts';
import type { TransportState } from '../src/types/storage.ts';
import { fixture, send } from './helpers.ts';

test('peer views derive directed permissions and registration, not remote connectivity', t => {
  const f = fixture(t);
  f.manifest.teamIds.push('other');
  f.manifest.roles.owner.sendTo = [{ role: 'worker', scope: 'same-team' }];
  f.manifest.roles.worker.sendTo = [];
  f.manifest.agents.push({ id: 'foreign', role: 'worker', team: 'other' }); f.save();
  const s = f.open(), human = s.bind('human', 'owner'), worker = s.bind('worker', 'receiver');
  const snapshot = () => JSON.stringify(s.database.all('SELECT * FROM attempts'));
  const before = snapshot();
  const peers = PeerPageSchema.parse(s.execute(human, { op: 'peers' })).items;
  const local = peers.find(p => p.id === 'worker')!, foreign = peers.find(p => p.id === 'foreign')!;
  assert.equal(local.canSend, true); assert.equal(local.canReceive, false); assert.equal(local.bindingRegistered, true);
  assert.equal(foreign.canSend, false); assert.equal(foreign.canReceive, false); assert.equal(foreign.bindingRegistered, false);
  assert.equal(snapshot(), before);
  assert.throws(() => s.execute(human, send('denied', 'foreign')), { code: 'DENIED' });
  s.release(worker);
  assert.equal(PeerPageSchema.parse(s.execute(human, { op: 'peers' })).items.find(p => p.id === 'worker')!.bindingRegistered, false);
});

test('peer history uses bounded participant windows, preserves sparse cursors and never ACKs', t => {
  const f = fixture(t);
  f.manifest.agents.push({ id: 'other', role: 'worker', team: 'main' });
  f.manifest.roles.worker.sendTo.push({ role: 'worker', scope: 'same-team' }); f.save();
  const s = f.open(), human = s.bind('human', 'owner'), worker = s.bind('worker', 'receiver');
  for (let i = 0; i < 21; i++) s.execute(human, send('other-' + i, 'other'));
  s.execute(human, send('wanted', 'worker', 'visible outgoing'));
  s.execute(worker, send('incoming', 'human', 'visible incoming'));
  s.execute(worker, send('private', 'other', 'NOT_A_PARTICIPANT'));
  const snapshot = () => JSON.stringify({ messages: s.database.all('SELECT * FROM messages'), operations: s.database.all('SELECT * FROM operations') });
  const before = snapshot();
  const first = MessagePageSchema.parse(s.execute(human, { op: 'history', peer: 'worker', limit: 20 }));
  assert.deepEqual(first.items, []); assert.equal(first.next, 20);
  const second = MessagePageSchema.parse(s.execute(human, { op: 'history', peer: 'worker', after: first.next, limit: 20 }));
  assert.deepEqual(second.items.map(m => m.body), ['visible outgoing', 'visible incoming']); assert.equal(second.next, null);
  assert.equal(JSON.stringify(s.execute(human, { op: 'history', limit: 50 })).includes('NOT_A_PARTICIPANT'), false);
  assert.deepEqual(MessagePageSchema.parse(s.execute(human, { op: 'history', peer: 'human', limit: 50 })).items, []);
  assert.equal(snapshot(), before);
  assert.throws(() => s.execute(human, { op: 'history', peer: 'unknown' }), { code: 'DENIED' });
  assert.throws(() => RequestSchema.parse({ op: 'inbox', peer: 'worker' }));
});

test('compact footer uses a yellow half-dot when connected notifications are paused', t => {
  const f = fixture(t), s = f.open(), human = s.bind('human', 'owner');
  const status = StatusSchema.parse(s.execute(human, { op: 'status' }));
  const theme = { fg: (color: string, text: string) => `[${color}]${text}` };
  for (const transport of ['pending', 'connected', 'degraded', 'stopped'] as const) {
    const attention = { paused: true, pendingRevision: 0, announcedRevision: 0, stopped: false };
    const inactive = transport === 'connected';
    const dot = inactive ? '◐' : '○';
    const text = footerStatus(status, transport, attention, theme);
    assert.equal(text, `[${inactive ? 'warning' : 'error'}]${dot} Manifold · human · 0 pending · paused`);
    assert.equal(footerStatus(status, transport), `${transport === 'connected' ? '●' : '○'} Manifold · human · 0 pending`);
  }
  const watchdog = { paused: true, retryAttempt: 0, nextRetryAt: null, lastError: null, readError: null, pendingAcks: 0 };
  assert.equal(footerStatus(status, 'connected', undefined, theme, watchdog),
    '[warning]◐ Manifold · human · 0 pending');
});

test('inspector pages peers and returns without state changes or new model messages', async t => {
  const f = fixture(t);
  for (let i = 0; i < 23; i++) f.manifest.agents.push({ id: 'peer-' + i.toString().padStart(2, '0'), role: 'worker', team: 'main' });
  f.save(); const s = f.open(), human = s.bind('human', 'owner');
  const choices = ['Peers and routes', 'Next page', 'Previous page', 'Back', 'Close'];
  let calls = 0;
  const ctx = { ui: { select: async (title: string, options: string[]) => {
    assert.ok(options.length <= 23);
    if (title.startsWith('Peers')) {
      assert.match(title, /NOT proof of liveness/);
      assert.ok(options.some(o => o.includes('send:yes receive:yes')));
    } else { assert.match(title, /Peer liveness is unknown/); assert.match(title, /Broker: connected/); }
    const choice = choices[calls++]; assert.ok(options.includes(choice)); return choice;
  } } } as unknown as ExtensionContext;
  const before = JSON.stringify(s.database.all('SELECT * FROM attempts'));
  await inspect(ctx, s, human, () => 'connected', () => undefined);
  assert.equal(calls, choices.length);
  assert.equal(JSON.stringify(s.database.all('SELECT * FROM attempts')), before);
  assert.equal(s.database.get('SELECT COUNT(*) AS n FROM operations')!.n, 0);
});

test('message viewer is scrollable, width-bounded, plain text and read-only', async t => {
  const f = fixture(t), s = f.open(), human = s.bind('human', 'owner');
  s.execute(human, send('body', 'worker', '\u001b[31mRED\u001b[0m\u001b]0;spoof\u0007\n' + 'emoji 👋 中文\n'.repeat(60)));
  let selects = 0, renders = 0;
  const ctx = { ui: {
    select: async (_title: string, options: string[]) => selects++ === 0 ? options[0] : 'Back',
    custom: async (factory: Function) => new Promise<void>(resolve => {
      const component = factory({ terminal: { rows: 24 }, requestRender: () => { renders++; } },
        { fg: (_: string, s: string) => s }, { matches: (data: string, key: string) => data === key }, resolve);
      for (const width of [18, 72]) {
        const lines: string[] = component.render(width);
        assert.ok(lines.length <= 24); assert.ok(lines.every(line => visibleWidth(line) <= width));
        assert.equal(lines.join('\n').includes('\u001b'), false);
      }
      component.handleInput('tui.select.pageDown'); component.render(72);
      component.handleInput('tui.select.pageUp'); component.invalidate(); component.render(72);
      component.handleInput('tui.select.cancel');
    }),
  } } as unknown as ExtensionContext;
  await inspect(ctx, s, human, () => 'connected', () => undefined, 'worker');
  assert.equal(selects, 2); assert.equal(renders, 2);
  assert.equal(s.database.get('SELECT processed_at FROM messages')!.processed_at, null);
  assert.equal(s.database.get('SELECT COUNT(*) AS n FROM operations')!.n, 1);
  assert.equal(plainText('\u001b[31mred\u001b[0m\u0000'), 'red\ufffd');
});

test('transport status callback reports degradation/stopping and isolates presentation failures', async t => {
  const f = fixture(t), s = f.open(), binding = s.bind('human', 'owner');
  const states: TransportState[] = [];
  const pump = new NotificationPump(s, binding, () => {}, 'invalid-scheme://invalid', () => { states.push(pump.state); throw new Error('UI unavailable'); });
  try {
    pump.start(); await sleep(0); assert.equal(pump.state, 'degraded');
    assert.deepEqual(states, ['degraded']);
  } finally { await pump.stop(); }
  assert.equal(pump.state, 'stopped'); assert.deepEqual(states, ['degraded', 'stopped']);
});

test('whole-inspector abort exits every menu depth and message details without reopening parents', async t => {
  const f = fixture(t), s = f.open(), human = s.bind('human', 'owner');
  s.execute(human, send('cancel-probe'));
  for (const depth of ['overview', 'peers', 'history', 'peer-history', 'message', 'direct-history', 'direct-message']) {
    const controller = new AbortController();
    let calls = 0, viewed = false;
    const ctx = { ui: {
      select: async (title: string, options: string[], opts: { signal: AbortSignal }) => {
        calls++; assert.equal(opts.signal, controller.signal); assert.equal(controller.signal.aborted, false);
        if (title.includes('Project:')) {
          if (depth === 'overview') { controller.abort(); return undefined; }
          return depth === 'peers' || depth === 'peer-history' ? 'Peers and routes' : 'Sent/received history';
        }
        if (title.startsWith('Peers') && depth === 'peer-history') return options.find(row => row.startsWith('worker ·'));
        if (depth.endsWith('message')) return options[0];
        controller.abort(); return undefined;
      },
      custom: async (factory: Function) => new Promise<void>(resolve => {
        viewed = true;
        const component = factory({ terminal: { rows: 24 }, requestRender: () => {} },
          { fg: (_: string, text: string) => text }, { matches: () => false }, resolve);
        controller.abort(); component.dispose();
      }),
    } } as unknown as ExtensionContext;
    await inspect(ctx, s, human, () => 'connected', () => undefined, depth.startsWith('direct-') ? 'worker' : undefined, controller.signal);
    assert.equal(calls, depth === 'overview' || depth.startsWith('direct-') ? 1 : depth === 'peer-history' ? 3 : 2, depth);
    assert.equal(viewed, depth.endsWith('message'), depth);
    assert.equal(controller.signal.aborted, true);
  }
  assert.equal(s.database.get('SELECT processed_at FROM messages')!.processed_at, null);
  assert.equal(s.database.get('SELECT COUNT(*) AS n FROM operations')!.n, 1);
});
