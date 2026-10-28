import { randomUUID } from 'node:crypto';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { safeError } from '../errors.ts';
import { loadFeed } from './message-feed.ts';
import { MessagesOverlay } from './messages-overlay.ts';
import type { MessagesAction } from './messages-overlay.ts';
import type { Store } from '../storage/store.ts';
import type { Binding } from '../types/storage.ts';

type RoomChoice = { id: string; label: string; closed: boolean; unread: number };
type PageLike = { items?: any[]; roomItems?: any[] };

function rooms(store: Store, binding: Binding): RoomChoice[] {
  const page = store.execute(binding, { op: 'org.teams', limit: 50 }) as PageLike & { items?: any[] };
  const inbox = store.execute(binding, { op: 'inbox' }) as PageLike;
  return (page.items ?? []).flatMap((team: any) => {
    const room = team.room;
    if (!room?.id) return [];
    return [{ id: String(room.id), label: String(team.name ?? team.id),
      closed: room.closedAt != null,
      unread: (inbox.roomItems ?? []).filter((item: any) => item.room === room.id).length }];
  });
}

async function openRoom(ctx: ExtensionContext, store: Store, binding: Binding, room: RoomChoice): Promise<void> {
  for (;;) {
    let messages: PageLike;
    try { messages = store.execute(binding, { op: 'room.read', room: room.id, limit: 50 }) as PageLike; }
    catch (error) { const safe = safeError(error); ctx.ui.notify(safe.code + ': ' + safe.message, 'error'); return; }
    const inbox = store.execute(binding, { op: 'inbox' }) as PageLike;
    const unread = (inbox.roomItems ?? []).filter((item: any) => item.room === room.id).length;
    const preview = (messages.items ?? []).slice(-10)
      .map((message: any) => String(message.sender) + ': ' + String(message.body).replace(/\s+/g, ' ').slice(0, 120))
      .join('\n');
    const title = 'Room ' + room.label + (room.closed ? ' (closed)' : '') + ' · ' + unread + ' unread\n\n' +
      (preview || '(no messages)');
    const action = await ctx.ui.select(title, ['Post a message', 'Acknowledge latest', 'Back']);
    if (!action || action === 'Back') return;
    try {
      if (action === 'Post a message') {
        const body = await ctx.ui.editor('Message', '');
        if (!body?.trim()) continue;
        store.execute(binding, { op: 'room.post', requestId: 'tui-' + randomUUID(),
          room: room.id, conversationId: 'tui', body });
        ctx.ui.notify('Message posted.', 'info');
      } else {
        const item = (inbox.roomItems ?? []).find((entry: any) => entry.room === room.id);
        if (!item) { ctx.ui.notify('No unread room message to acknowledge.', 'info'); continue; }
        store.execute(binding, { op: 'ack', requestId: 'tui-' + randomUUID(), messageId: item.id });
        ctx.ui.notify('Acknowledged.', 'info');
      }
    } catch (error) { const safe = safeError(error); ctx.ui.notify(safe.code + ': ' + safe.message, 'error'); }
  }
}

/** Human-facing Messages/Rooms screen; native TUI prompts, same store/service as agents. */
async function openRoomPicker(ctx: ExtensionContext, store: Store, binding: Binding): Promise<void> {
  for (;;) {
    const available = rooms(store, binding);
    if (!available.length) { ctx.ui.notify('No team rooms are available.', 'info'); return; }
    const choice = await ctx.ui.select('Messages · rooms', available.map(room =>
      (room.closed ? '[closed] ' : '') + room.label + (room.unread ? ' · ' + room.unread + ' unread' : '')));
    if (!choice) return;
    const label = choice.replace(/^\[closed\] /, '').replace(/ · \d+ unread$/, '');
    const selected = available.find(room => room.label === label);
    if (!selected) return;
    await openRoom(ctx, store, binding, selected);
  }
}

/** Human Messages screen: live unified feed when the host supports custom TUI. */
export async function openMessages(ctx: ExtensionContext, store: Store, binding: Binding): Promise<void> {
  const custom = (ctx.ui as typeof ctx.ui & { custom?: unknown }).custom;
  if (typeof custom !== 'function') return openRoomPicker(ctx, store, binding);
  for (;;) {
    const result = await ctx.ui.custom<MessagesAction>(
      (tui, theme, _keys, done) => new MessagesOverlay(tui, theme, () => loadFeed(store, binding), done),
      { overlay: true, overlayOptions: { width: '92%', maxHeight: '85%', margin: 1 } },
    );
    if (!result) return;
    try {
      if (result.action === 'ack') {
        store.execute(binding, { op: 'ack', requestId: 'tui-' + randomUUID(), messageId: result.messageId });
        ctx.ui.notify('Acknowledged room delivery.', 'info');
        continue;
      }
      const body = await ctx.ui.editor('Room message', '');
      if (!body?.trim()) continue;
      store.execute(binding, { op: 'room.post', requestId: 'tui-' + randomUUID(),
        room: result.roomId, conversationId: 'tui', body });
      ctx.ui.notify('Message posted.', 'info');
    } catch (error) {
      const safe = safeError(error);
      ctx.ui.notify(safe.code + ': ' + safe.message, 'error');
    }
  }
}
