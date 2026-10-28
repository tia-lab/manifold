import test from 'node:test';
import assert from 'node:assert/strict';
import { visibleWidth } from '@earendil-works/pi-tui';
import { ManifoldOverlay, renderOverlay, showManifoldOverlay } from '../src/tui/overlay.ts';
import type { MenuAction, MenuView } from '../src/tui/menu.ts';

const theme = { fg: (_color: string, text: string) => text } as never;
const view: MenuView = {
  title: 'Manifold',
  lines: ['Project: p', 'Identity: worker · connected', 'Pending: 2'],
  items: [
    { action: 'inspect', label: 'Inspect', hint: 'connection, routes, history' },
    { action: 'doctor', label: 'Doctor', hint: 'configuration and capacity' },
    { action: 'quit', label: 'Quit', hint: 'close' },
  ],
};

test('the overlay renders within narrow and wide widths', () => {
  for (const width of [32, 64, 100]) {
    const lines = renderOverlay(view, width, 0, theme);
    assert.ok(lines.some(line => line.includes('Inspect')));
    assert.ok(lines.some(line => line.includes('Selected:')));
    assert.ok(lines[0]!.includes('╭'));
    assert.ok(lines.at(-1)!.includes('╰'));
    for (const line of lines) assert.equal(visibleWidth(line), width, line);
  }
});

test('selection wraps, enter returns the action, and close is single-shot', () => {
  const results: Array<MenuAction | undefined> = [];
  const tui = { terminal: { rows: 40 }, requestRender: () => {} } as never;
  const overlay = new ManifoldOverlay(tui, theme, () => view, action => results.push(action));
  overlay.handleInput('j');
  overlay.handleInput('\r');
  assert.deepEqual(results, ['doctor']);
  overlay.handleInput('q');
  assert.equal(results.length, 1);
  overlay.dispose();
});

test('escape closes without an action and an empty view is safe', () => {
  const results: Array<MenuAction | undefined> = [];
  const tui = { terminal: { rows: 40 }, requestRender: () => {} } as never;
  const overlay = new ManifoldOverlay(tui, theme, () => view, action => results.push(action));
  overlay.handleInput('\u001b');
  assert.equal(results.length, 1);
  assert.equal(results[0], undefined);
  const empty = new ManifoldOverlay(tui, theme, () => ({ title: 'Manifold', lines: [], items: [] }),
    action => results.push(action));
  assert.doesNotThrow(() => empty.render(40));
  empty.dispose();
});

test('the select fallback keeps RPC and test hosts working', async () => {
  const ctx = { ui: { select: async () => 'Quit' } } as never;
  assert.equal(await showManifoldOverlay(ctx, () => view), 'quit');
});
