import { randomUUID } from 'node:crypto';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { safeError } from '../errors.ts';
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
export async function openMessages(ctx: ExtensionContext, store: Store, binding: Binding): Promise<void> {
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
