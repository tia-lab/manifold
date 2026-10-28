import test from 'node:test';
import assert from 'node:assert/strict';
import { MessagesOverlay } from '../src/tui/messages-overlay.ts';
import { filters, visibleItems } from '../src/tui/message-feed.ts';
import type { FeedSnapshot } from '../src/tui/message-feed.ts';

const theme = { fg: (_color: string, text: string) => text } as never;
const snapshot: FeedSnapshot = {
  rooms: [{ id: 'room-a', name: 'eng-a', closed: false }],
  items: [
    { key: 'room:r1', kind: 'room', id: 'r1', roomId: 'room-a', roomName: 'eng-a',
      sender: 'arch-a', body: 'DESIGN ready', at: 2, unread: true, ackId: 'r1' },
    { key: 'dm:d1', kind: 'dm', id: 'd1', sender: 'pm-1', recipient: 'lead',
      body: 'Review the design', at: 1, unread: false },
  ],
};

test('feed filters expose all, unread, DMs and room views', () => {
  assert.equal(filters(snapshot).length, 4);
  const unread = filters(snapshot).find(filter => filter.kind === 'unread')!;
  assert.equal(visibleItems(snapshot, unread).length, 1);
  const dm = filters(snapshot).find(filter => filter.kind === 'dm')!;
  assert.equal(visibleItems(snapshot, dm)[0]!.kind, 'dm');
  const room = filters(snapshot).find(filter => filter.kind === 'room')!;
  assert.equal(visibleItems(snapshot, room)[0]!.roomName, 'eng-a');
});

test('the overlay renders and acknowledges the selected unread message', () => {
  const results: any[] = [];
  const tui = { terminal: { rows: 40 }, requestRender: () => {} } as never;
  const overlay = new MessagesOverlay(tui, theme, () => snapshot, result => results.push(result));
  const lines = overlay.render(100);
  assert.ok(lines.some(line => line.includes('Messages · live')));
  assert.ok(lines.some(line => line.includes('eng-a')));
  overlay.handleInput('a');
  assert.deepEqual(results, [{ action: 'ack', messageId: 'r1' }]);
  overlay.dispose();
});

test('the overlay switches to the Unread filter and does not ACK read mail', () => {
  const results: any[] = [];
  const tui = { terminal: { rows: 40 }, requestRender: () => {} } as never;
  const overlay = new MessagesOverlay(tui, theme, () => snapshot, result => results.push(result));
  overlay.handleInput('l');
  overlay.handleInput('a');
  assert.deepEqual(results, [{ action: 'ack', messageId: 'r1' }]);
  overlay.dispose();

  const second: any[] = [];
  const readOnly = new MessagesOverlay(tui, theme, () => ({ ...snapshot, items: [snapshot.items[1]!] }), result => second.push(result));
  readOnly.handleInput('a');
  assert.equal(second.length, 0);
  readOnly.dispose();
});

test('room filter can request a post and all filter refuses it', () => {
  const results: any[] = [];
  const tui = { terminal: { rows: 40 }, requestRender: () => {} } as never;
  const overlay = new MessagesOverlay(tui, theme, () => snapshot, result => results.push(result));
  overlay.handleInput('p');
  assert.deepEqual(results, []);
  overlay.handleInput('l');
  overlay.handleInput('l');
  overlay.handleInput('l');
  // All -> Unread -> DMs -> eng-a
  overlay.handleInput('p');
  assert.deepEqual(results, [{ action: 'post', roomId: 'room-a' }]);
  overlay.dispose();
});
