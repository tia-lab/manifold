import type { Store } from '../storage/store.ts';
import type { Binding } from '../types/storage.ts';

export type FeedKind = 'dm' | 'room';
export type FeedItem = {
  key: string; kind: FeedKind; id: string; sender: string; recipient?: string;
  roomId?: string; roomName?: string; body: string; at: number; unread: boolean;
  ackId?: string; sequence?: number;
};
export type FeedRoom = { id: string; name: string; closed: boolean };
export type FeedSnapshot = { items: FeedItem[]; rooms: FeedRoom[] };
export type FeedFilter = {
  key: string; label: string; kind: 'all' | 'unread' | 'dm' | 'room'; roomId?: string;
};
type Page = { items?: any[]; roomItems?: any[]; next?: string | number | null };

function teams(store: Store, binding: Binding): any[] {
  const out: any[] = [];
  let after: string | undefined;
  for (;;) {
    const page = store.execute(binding, { op: 'org.teams', after, limit: 50 }) as any;
    out.push(...(page.items ?? []));
    if (!page.next) return out;
    after = String(page.next);
  }
}

function history(store: Store, binding: Binding): any[] {
  const out: any[] = [];
  let after = 0;
  for (let page = 0; page < 10; page += 1) {
    const result = store.execute(binding, { op: 'history', after, limit: 50 }) as Page;
    out.push(...(result.items ?? []));
    if (result.next == null) break;
    after = Number(result.next);
  }
  return out;
}

function roomHistory(store: Store, binding: Binding, roomId: string): any[] {
  const out: any[] = [];
  let after = 0;
  for (let page = 0; page < 10; page += 1) {
    try {
      const result = store.execute(binding, { op: 'room.read', room: roomId, after, limit: 50 }) as Page;
      out.push(...(result.items ?? []));
      if (result.next == null) break;
      after = Number(result.next);
    } catch { break; }
  }
  return out;
}

/** Load one bounded, read-only view of DMs and every readable team room. */
export function loadFeed(store: Store, binding: Binding): FeedSnapshot {
  const allTeams = teams(store, binding);
  const rooms: FeedRoom[] = allTeams.flatMap(team => team.room
    ? [{ id: String(team.room.id), name: String(team.name ?? team.id), closed: team.room.closedAt != null }]
    : []);
  const roomNames = new Map(rooms.map(room => [room.id, room.name]));
  const inbox = store.execute(binding, { op: 'inbox', limit: 50 }) as Page;
  const unreadDm = new Set((inbox.items ?? []).map(item => String(item.id)));
  const unreadRoom = new Set((inbox.roomItems ?? []).map(item => String(item.id)));
  const items = new Map<string, FeedItem>();
  for (const message of history(store, binding)) {
    const id = String(message.id);
    items.set('dm:' + id, {
      key: 'dm:' + id, kind: 'dm', id, sender: String(message.sender),
      recipient: String(message.recipient), body: String(message.body),
      at: Number(message.createdAt), unread: unreadDm.has(id), sequence: Number(message.sequence),
      ...(unreadDm.has(id) ? { ackId: id } : {}),
    });
  }
  for (const room of rooms) {
    for (const message of roomHistory(store, binding, room.id)) {
      const id = String(message.id);
      items.set('room:' + id, {
        key: 'room:' + id, kind: 'room', id, sender: String(message.sender),
        roomId: room.id, roomName: room.name, body: String(message.body),
        at: Number(message.createdAt), unread: unreadRoom.has(id),
        ...(unreadRoom.has(id) ? { ackId: id } : {}),
      });
    }
  }
  // Unread mail stays visible even if the bounded history window is old.
  for (const message of inbox.items ?? []) {
    const id = String(message.id);
    if (items.has('dm:' + id)) continue;
    items.set('dm:' + id, {
      key: 'dm:' + id, kind: 'dm', id, sender: String(message.sender),
      recipient: String(message.recipient), body: String(message.body),
      at: Number(message.createdAt), unread: true, sequence: Number(message.sequence), ackId: id,
    });
  }
  for (const message of inbox.roomItems ?? []) {
    const id = String(message.id);
    if (items.has('room:' + id)) continue;
    const roomId = String(message.room);
    items.set('room:' + id, {
      key: 'room:' + id, kind: 'room', id, sender: String(message.sender),
      roomId, roomName: roomNames.get(roomId) ?? roomId, body: String(message.body),
      at: Number(message.createdAt), unread: true, ackId: id,
    });
  }
  return {
    rooms,
    items: [...items.values()].sort((a, b) => b.at - a.at || (a.key < b.key ? 1 : -1)).slice(0, 300),
  };
}

export function filters(snapshot: FeedSnapshot): FeedFilter[] {
  const unread = snapshot.items.filter(item => item.unread).length;
  const dms = snapshot.items.filter(item => item.kind === 'dm').length;
  return [
    { key: 'all', label: 'All (' + snapshot.items.length + ')', kind: 'all' },
    { key: 'unread', label: 'Unread (' + unread + ')', kind: 'unread' },
    { key: 'dm', label: 'DMs (' + dms + ')', kind: 'dm' },
    ...snapshot.rooms.map(room => ({
      key: 'room:' + room.id, label: (room.closed ? '○ ' : '') + room.name +
        ' (' + snapshot.items.filter(item => item.roomId === room.id).length + ')',
      kind: 'room' as const, roomId: room.id,
    })),
  ];
}

export function visibleItems(snapshot: FeedSnapshot, filter: FeedFilter): FeedItem[] {
  if (filter.kind === 'unread') return snapshot.items.filter(item => item.unread);
  if (filter.kind === 'dm') return snapshot.items.filter(item => item.kind === 'dm');
  if (filter.kind === 'room') return snapshot.items.filter(item => item.roomId === filter.roomId);
  return snapshot.items;
}
