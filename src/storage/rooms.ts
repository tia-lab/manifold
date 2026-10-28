import { randomUUID } from 'node:crypto';
import { ManifoldError, requireThat } from '../errors.ts';
import { digest, findAgent } from '../policy.ts';
import type { Limits } from '../types/limits.ts';
import type { Manifest } from '../types/policy.ts';
import { RoomPostResultSchema, RoomPostSchema, RoomReadSchema } from '../types/protocol.ts';
import type { Ack } from '../types/protocol.ts';
import type { Database } from './database.ts';

export type RoomPost = import('zod').infer<typeof RoomPostSchema>;
export type RoomRead = import('zod').infer<typeof RoomReadSchema>;
export type RoomPostResult = import('zod').infer<typeof RoomPostResultSchema>;
export type RoomDelivery = { id: string; room: string; sender: string; conversationId: string;
  correlationId: string | null; body: string; createdAt: number };
export type RoomReadItem = { id: string; sender: string; conversationId: string; correlationId: string | null;
  body: string; createdAt: number };
export type RoomReadResult = { ok: true; items: RoomReadItem[]; next: number | null };
type RoomRow = { id: string; team: string; closed_at: number | null; team_state: string };
const ROOM_CAPACITY = 64;

/**
 * Durable first-class team rooms. One room message row; one delivery row per active member.
 * The sender is not a delivery. Observers are explicit room_readers (read-only) and get no
 * unread count or attention. This service owns no transport; Store handles ACK and later
 * inbox/attention integration.
 */
export class RoomService {
  private readonly database: Database;
  private readonly policy: Manifest;
  private readonly limits: Limits;

  constructor(database: Database, policy: Manifest, limits: Limits) {
    this.database = database;
    this.policy = policy;
    this.limits = limits;
  }

  /** Internal creation point for slice 1; team policy calls this in slice 3. */
  open(teamId: string): string {
    const team = this.database.get('SELECT id, state FROM teams WHERE id=?', teamId) as
      { id?: string; state?: string } | undefined;
    requireThat(team, 'INVALID_REQUEST', 'Unknown team.');
    requireThat(team.state !== 'retired' && team.state !== 'archived', 'CONFLICT',
      'Cannot open a room for a retired or archived team.');
    const existing = this.database.get('SELECT id FROM rooms WHERE team=?', teamId) as { id?: string } | undefined;
    if (existing) return String(existing.id);
    const id = randomUUID();
    this.database.run('INSERT INTO rooms(id,team,created_at) VALUES(?,?,?)', id, teamId, Date.now());
    return id;
  }

  post(actor: string, request: RoomPost): RoomPostResult {
    const room = this.room(request.room);
    requireThat(room.closed_at === null, 'CONFLICT', 'Room is closed; no new messages.');
    requireThat(room.team_state !== 'retired' && room.team_state !== 'archived', 'CONFLICT',
      'Room team is retired or archived.');
    requireThat(this.member(room.team, actor), 'DENIED', 'Only an active team member may post to its room.');
    const prior = this.database.get('SELECT digest, result FROM room_operations WHERE actor=? AND request_id=?',
      actor, request.requestId) as { digest?: string; result?: string } | undefined;
    if (prior) {
      requireThat(prior.digest === digest(request), 'CONFLICT',
        'Request ID already has different canonical input.');
      try { return JSON.parse(String(prior.result)) as RoomPostResult; }
      catch { throw new ManifoldError('STORAGE_UNAVAILABLE', 'Corrupt room receipt; preserve history.'); }
    }
    const recipients = this.database.all('SELECT agent FROM team_members WHERE team=? AND left_at IS NULL' +
      ' AND agent<>? ORDER BY agent', room.team, actor).map(row => String(row.agent));
    for (const recipient of recipients) {
      const pending = Number((this.database.get(
        'SELECT (SELECT COUNT(*) FROM messages WHERE recipient=? AND processed_at IS NULL)' +
        ' + (SELECT COUNT(*) FROM room_deliveries WHERE recipient=? AND processed_at IS NULL) AS n',
        recipient, recipient) as { n?: number } | undefined)?.n ?? 0);
      requireThat(pending < ROOM_CAPACITY, 'LIMIT',
        'Room delivery capacity reached for ' + recipient + '; recipients can ACK to drain it.');
    }
    return this.database.transaction(() => {
      const id = randomUUID(), now = Date.now();
      this.database.run(
        'INSERT INTO room_messages(id,room,sender,conversation,correlation,body,created_at) VALUES(?,?,?,?,?,?,?)',
        id, room.id, actor, request.conversationId, request.correlationId ?? null, request.body, now);
      for (const recipient of recipients)
        this.database.run('INSERT INTO room_deliveries(message,recipient) VALUES(?,?)', id, recipient);
      const result: RoomPostResult = { accepted: true, op: 'room.post', messageId: id, room: room.id,
        delivered: recipients.length };
      this.database.run('INSERT INTO room_operations(actor,request_id,digest,result,message_id) VALUES(?,?,?,?,?)',
        actor, request.requestId, digest(request), JSON.stringify(result), id);
      return result;
    });
  }

  read(actor: string, request: RoomRead): RoomReadResult {
    const room = this.room(request.room);
    requireThat(this.member(room.team, actor) || this.isOwner(actor) || this.reader(room.id, actor), 'DENIED',
      'Room access requires active team membership, a room read grant, or owner oversight.');
    type Row = { seq?: number; id?: string; sender?: string; conversation?: string;
      correlation?: string | null; body?: string; created_at?: number };
    const rows = this.database.all('SELECT seq,id,sender,conversation,correlation,body,created_at' +
      ' FROM room_messages WHERE room=? AND seq>? ORDER BY seq LIMIT ?',
      room.id, request.after, request.limit + 1) as Row[];
    const window = rows.slice(0, request.limit);
    return { ok: true, items: window.map(row => ({ id: String(row.id), sender: String(row.sender),
      conversationId: String(row.conversation), correlationId: row.correlation == null ? null : String(row.correlation),
      body: String(row.body), createdAt: Number(row.created_at) })),
    next: rows.length > request.limit ? Number(rows[request.limit - 1]?.seq ?? 0) : null };
  }

  /** Room ACK uses the same exact message id; receipts live in room_operations, not operations. */
  ack(actor: string, request: Ack): { accepted: true; op: 'ack'; messageId: string; sequence: number } | undefined {
    const delivery = this.delivery(actor, request.messageId);
    if (!delivery) return undefined;
    const prior = this.database.get('SELECT digest, result FROM room_operations WHERE actor=? AND request_id=?',
      actor, request.requestId) as { digest?: string; result?: string } | undefined;
    if (prior) {
      requireThat(prior.digest === digest(request), 'CONFLICT',
        'Request ID already has different canonical input.');
      try { return JSON.parse(String(prior.result)); }
      catch { throw new ManifoldError('STORAGE_UNAVAILABLE', 'Corrupt room receipt; preserve history.'); }
    }
    this.database.run('UPDATE room_deliveries SET processed_at=COALESCE(processed_at,?)' +
      ' WHERE message=? AND recipient=?', Date.now(), request.messageId, actor);
    const result = { accepted: true as const, op: 'ack' as const, messageId: request.messageId, sequence: delivery.sequence };
    this.database.run('INSERT INTO room_operations(actor,request_id,digest,result,message_id) VALUES(?,?,?,?,?)',
      actor, request.requestId, digest(request), JSON.stringify(result), request.messageId);
    return result;
  }

  /** Unread room deliveries for inbox; bounded. */
  pending(actor: string, limit: number): RoomDelivery[] {
    type PendingRow = { id?: string; room?: string; sender?: string; conversation?: string;
      correlation?: string | null; body?: string; created_at?: number };
    const rows = this.database.all('SELECT d.message AS id, m.room, m.sender, m.conversation,' +
      ' m.correlation, m.body, m.created_at FROM room_deliveries d' +
      ' JOIN room_messages m ON m.id=d.message' +
      ' WHERE d.recipient=? AND d.processed_at IS NULL ORDER BY d.rowid LIMIT ?', actor, limit) as PendingRow[];
    return rows.map(row => ({ id: String(row.id), room: String(row.room), sender: String(row.sender),
      conversationId: String(row.conversation), correlationId: row.correlation == null ? null : String(row.correlation),
      body: String(row.body), createdAt: Number(row.created_at) }));
  }
  pendingCount(actor: string): number {
    return Number((this.database.get('SELECT COUNT(*) AS n FROM room_deliveries' +
      ' WHERE recipient=? AND processed_at IS NULL', actor) as { n?: number } | undefined)?.n ?? 0);
  }
  /** Mark room deliveries observed and return a monotonic local revision (rowid sum). */
  observe(actor: string): number {
    const rows = this.database.all('SELECT rowid FROM room_deliveries' +
      ' WHERE recipient=? AND observed_at IS NULL AND processed_at IS NULL LIMIT 20', actor);
    if (rows.length) this.database.transaction(() => {
      for (const row of rows) this.database.run(
        'UPDATE room_deliveries SET observed_at=COALESCE(observed_at,?) WHERE rowid=?', Date.now(), row.rowid);
    });
    return Number((this.database.get('SELECT COALESCE(MAX(rowid),0) AS revision FROM room_deliveries' +
      ' WHERE recipient=? AND processed_at IS NULL', actor) as { revision?: number } | undefined)?.revision ?? 0);
  }

  /** Returned delivery identity for Store.ack; undefined means this is not a room delivery. */
  delivery(actor: string, messageId: string): { sequence: number } | undefined {
    const row = this.database.get('SELECT m.seq FROM room_deliveries d' +
      ' JOIN room_messages m ON m.id=d.message WHERE d.message=? AND d.recipient=?',
      messageId, actor) as { seq?: number } | undefined;
    return row ? { sequence: Number(row.seq) } : undefined;
  }

  /** Prune only fully processed room messages over the cap; unread deliveries are retained. */
  prune(): void {
    const max = Number(this.limits.maxStoredRoomMessages ?? 100_000);
    let total = Number((this.database.get('SELECT COUNT(*) AS n FROM room_messages') as { n?: number } | undefined)?.n ?? 0);
    while (total > max) {
      const excess = total - max;
      const rows = this.database.all('SELECT m.id FROM room_messages m' +
        ' WHERE NOT EXISTS (SELECT 1 FROM room_deliveries d WHERE d.message=m.id AND d.processed_at IS NULL)' +
        ' ORDER BY m.seq LIMIT ?', Math.min(200, excess)).map(row => String(row.id));
      if (!rows.length) return;
      for (const id of rows) {
        this.database.run('DELETE FROM room_operations WHERE message_id=?', id);
        this.database.run('DELETE FROM room_messages WHERE id=?', id);
      }
      total -= rows.length;
    }
  }

  private room(id: string): RoomRow {
    const row = this.database.get('SELECT r.id,r.team,r.closed_at,t.state AS team_state' +
      ' FROM rooms r JOIN teams t ON t.id=r.team WHERE r.id=?', id) as RoomRow | undefined;
    requireThat(row, 'INVALID_REQUEST', 'Unknown room.');
    return row;
  }
  private member(team: string, actor: string): boolean {
    return Boolean(this.database.get('SELECT 1 AS ok FROM team_members' +
      ' WHERE team=? AND agent=? AND left_at IS NULL', team, actor));
  }
  private reader(room: string, actor: string): boolean {
    return Boolean(this.database.get('SELECT 1 AS ok FROM room_readers' +
      ' WHERE room=? AND agent=? AND revoked_at IS NULL', room, actor));
  }
  private isOwner(actor: string): boolean {
    return findAgent(this.policy, actor).role === this.policy.humanFacingRole;
  }
}
