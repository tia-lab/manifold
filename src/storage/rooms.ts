import { randomUUID } from 'node:crypto';
import { ManifoldError, requireThat } from '../errors.ts';
import { CONTROL_SENDER, digest, findAgent } from '../policy.ts';
import type { Limits } from '../types/limits.ts';
import type { Manifest } from '../types/policy.ts';
import { ROOM_DIGEST_PARTICIPANTS, ROOM_DIGEST_PREVIEW, ROOM_DIGEST_RECENT, RoomDigestResultSchema,
  RoomDigestSchema, RoomGrantSchema, RoomPostResultSchema, RoomPostSchema, RoomReadSchema,
  RoomRequestSchema, RoomRevokeSchema } from '../types/protocol.ts';
import type { Ack } from '../types/protocol.ts';
import type { Database } from './database.ts';
import { GateRunner, applyExternal, gateTransaction, identityVerdict } from './gate.ts';
import { GATE_DECISION_INSERT } from './schema.ts';
import type { AuthorityView, GateRecord, GateStage } from '../types/gate.ts';

export type RoomPost = import('zod').infer<typeof RoomPostSchema>;
export type RoomRead = import('zod').infer<typeof RoomReadSchema>;
export type RoomDigest = import('zod').infer<typeof RoomDigestSchema>;
export type RoomDigestResult = import('zod').infer<typeof RoomDigestResultSchema>;
export type RoomPostResult = import('zod').infer<typeof RoomPostResultSchema>;
export type RoomGrant = import('zod').infer<typeof RoomGrantSchema>;
export type RoomRevoke = import('zod').infer<typeof RoomRevokeSchema>;
export type RoomRequest = import('zod').infer<typeof RoomRequestSchema>;
export type RoomDelivery = { id: string; sequence: number; room: string; sender: string; conversationId: string;
  correlationId: string | null; body: string; createdAt: number };
export type RoomReadItem = { id: string; sequence: number; sender: string; conversationId: string; correlationId: string | null;
  body: string; createdAt: number };
export type RoomReadResult = { ok: true; items: RoomReadItem[]; next: number | null };
type RoomRow = { id: string; team: string; closed_at: number | null; team_state: string };
const ROOM_CAPACITY = 64;
const CONTROL_CAPACITY = 64;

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
  /** The one gate runner; `post` is this front door's mutation. */
  private readonly gate = new GateRunner();

  constructor(database: Database, policy: Manifest, limits: Limits) {
    this.database = database;
    this.policy = policy;
    this.limits = limits;
  }

  /** Internal creation point; team policy calls this in slice 3. */
  open(teamId: string): string {
    return openTeamRoom(this.database, teamId).id;
  }

  /** Principal/owner grant of read-only room access; the grantee gets one control notice. */
  grant(actor: string, request: RoomGrant) {
    const room = this.room(request.room);
    requireThat(this.canAdmin(actor, room.team), 'DENIED',
      'Room grants require the team principal or owner.');
    requireThat(!this.member(room.team, request.agent), 'INVALID_REQUEST',
      'An active team member does not need a read grant.');
    findAgent(this.policy, request.agent);
    const prior = this.adminReplay(actor, request);
    if (prior) return prior;
    const existing = this.database.get('SELECT revoked_at FROM room_readers WHERE room=? AND agent=?',
      room.id, request.agent) as { revoked_at?: number | null } | undefined;
    const newlyGranted = !existing || existing.revoked_at !== null;
    if (newlyGranted) {
      const active = Number((this.database.get('SELECT COUNT(*) AS n FROM room_readers' +
        ' WHERE agent=? AND revoked_at IS NULL', request.agent) as { n?: number } | undefined)?.n ?? 0);
      requireThat(active < 8, 'LIMIT', 'Room read-grant cap reached for this agent (8).');
    }
    const result = { accepted: true as const, op: 'room.grant' as const, room: room.id, agent: request.agent };
    this.database.transaction(() => {
      this.database.run('INSERT INTO room_readers(room,agent,granted_at) VALUES(?,?,?)' +
        ' ON CONFLICT(room,agent) DO UPDATE SET granted_at=excluded.granted_at, revoked_at=NULL',
        room.id, request.agent, Date.now());
      if (newlyGranted) this.notifyAccess(request.agent, room.id, room.team, true);
      this.adminRecord(actor, request, result);
    });
    return result;
  }

  /** Ask the team principal for read access; no access is granted automatically. */
  request(actor: string, request: RoomRequest) {
    const room = this.room(request.room);
    const principal = (this.database.get('SELECT created_by FROM teams WHERE id=?', room.team) as
      { created_by?: string } | undefined)?.created_by;
    requireThat(principal, 'STORAGE_UNAVAILABLE', 'Room team has no principal; preserve history.');
    const access = this.isOwner(actor) ? 'owner' : this.member(room.team, actor) ? 'member' :
      this.reader(room.id, actor) ? 'granted' : this.hasRequested(actor, room.id) ? 'requested' : null;
    if (access) return { accepted: true as const, op: 'room.request' as const, room: room.id,
      agent: actor, principal, access };
    const prior = this.adminReplay(actor, request);
    if (prior) return prior;
    const result = { accepted: true as const, op: 'room.request' as const, room: room.id, agent: actor, principal };
    this.database.transaction(() => {
      this.notifyControl(String(principal), 'control-room-request-' + room.id, room.id,
        'Room access requested: agent ' + actor + ' asks to read team ' + room.team + ', room ' + room.id +
        '. Reason: ' + request.reason + '. Use room.grant if approved.');
      this.notifyControl(actor, 'control-room-request-sent-' + room.id, room.id,
        'Room access request sent for team ' + room.team + ', room ' + room.id + '; principal ' + principal +
        ' was notified. No access is granted until a grant control message arrives.');
      this.adminRecord(actor, request, result);
    });
    return result;
  }

  /** Revoke a read-only grant; idempotent. */
  revoke(actor: string, request: RoomRevoke) {
    const room = this.room(request.room);
    requireThat(this.canAdmin(actor, room.team), 'DENIED',
      'Room grants require the team principal or owner.');
    const prior = this.adminReplay(actor, request);
    if (prior) return prior;
    const active = Boolean(this.database.get('SELECT 1 AS ok FROM room_readers' +
      ' WHERE room=? AND agent=? AND revoked_at IS NULL', room.id, request.agent));
    const result = { accepted: true as const, op: 'room.revoke' as const, room: room.id, agent: request.agent };
    this.database.transaction(() => {
      this.database.run('UPDATE room_readers SET revoked_at=COALESCE(revoked_at,?)' +
        ' WHERE room=? AND agent=?', Date.now(), room.id, request.agent);
      if (active) this.notifyAccess(request.agent, room.id, room.team, false);
      this.adminRecord(actor, request, result);
    });
    return result;
  }

  post(actor: string, request: RoomPost, authority: AuthorityView): RoomPostResult {
    const room = this.room(request.room);
    requireThat(room.closed_at === null, 'CONFLICT', 'Room is closed; no new messages.');
    requireThat(room.team_state !== 'retired' && room.team_state !== 'archived', 'CONFLICT',
      'Room team is retired or archived.');
    // The budget stage resolves the recipient set once; the effect writes exactly those rows.
    const recipients: string[] = [];
    // Bound to the service, not to the budget literal the getter lives in.
    const pendingFor = (recipient: string) => this.pendingFor(recipient);
    // Identity (band A) ran outside, at the store front door; the runner re-reads only facts.
    return gateTransaction(this.gate, this.database, {
      stages: [this.budgetStage(room, actor, recipients), this.qualityStage()],
      identity: this.identityStage(), actor, request,
      context: () => ({ actor, op: 'room.post', requestId: request.requestId, now: Date.now(), authority,
        budget: {
          // Mail capacity belongs to the send front door; the room count is live per post.
          peerPending: 0, controlPending: 0,
          get roomPending() {
            let pending = 0;
            for (const recipient of recipients) pending = Math.max(pending, pendingFor(recipient));
            return pending;
          } } }),
      permissionHook: () => requireThat(this.member(room.team, actor), 'DENIED',
        'Only an active team member may post to its room.'),
      replay: () => this.postReplay(actor, request),
      record: decision => this.recordGate(decision),
    }, () => {
      const id = randomUUID(), now = Date.now();
      this.database.run(
        'INSERT INTO room_messages(id,room,sender,conversation,correlation,body,created_at) VALUES(?,?,?,?,?,?,?)',
        id, room.id, actor, request.conversationId, request.correlationId ?? null, request.body, now);
      for (const recipient of recipients)
        this.database.run('INSERT INTO room_deliveries(message,recipient) VALUES(?,?)', id, recipient);
      // Read-only observers are not members and get no delivery row, but a
      // control notice is the only non-polling way to wake them for new activity.
      const readers = this.database.all('SELECT agent FROM room_readers WHERE room=? AND revoked_at IS NULL' +
        ' ORDER BY agent', room.id) as Array<{ agent?: string }>;
      for (const reader of readers) if (reader.agent)
        this.notifyControl(String(reader.agent), 'control-room-message-' + room.id, id,
          'New room message from ' + actor + ' in team ' + room.team + ', room ' + room.id +
          ' (message ' + id + '). Read it with room.read, then ACK this control notice.');
      const result: RoomPostResult = { accepted: true, op: 'room.post', messageId: id, room: room.id,
        delivered: recipients.length };
      this.database.run('INSERT INTO room_operations(actor,request_id,digest,result,message_id) VALUES(?,?,?,?,?)',
        actor, request.requestId, digest(request), JSON.stringify(result), id);
      return result;
    });
  }
  // Phase 25: the receipt probe. A retry returns the stored result and records nothing.
  private postReplay(actor: string, request: RoomPost): RoomPostResult | undefined {
    const prior = this.database.get('SELECT digest, result FROM room_operations WHERE actor=? AND request_id=?',
      actor, request.requestId) as { digest?: string; result?: string } | undefined;
    if (!prior) return undefined;
    requireThat(prior.digest === digest(request), 'CONFLICT',
      'Request ID already has different canonical input.');
    try { return JSON.parse(String(prior.result)) as RoomPostResult; }
    catch { throw new ManifoldError('STORAGE_UNAVAILABLE', 'Corrupt room receipt; preserve history.'); }
  }
  // Phase 30: one live count per post; the per-recipient refusal still names the recipient.
  private budgetStage(room: RoomRow, actor: string, recipients: string[]): GateStage {
    return { id: 'budget', phase: 30, fail: 'closed', check: ({ context }) => {
      recipients.push(...this.database.all('SELECT agent FROM team_members WHERE team=? AND left_at IS NULL' +
        ' AND agent<>? ORDER BY agent', room.team, actor).map(row => String(row.agent)));
      const pending = context.budget ? context.budget.roomPending : 0;
      if (pending < ROOM_CAPACITY) return { kind: 'allow' };
      for (const recipient of recipients)
        requireThat(this.pendingFor(recipient) < ROOM_CAPACITY, 'LIMIT',
          'Room delivery capacity reached for ' + recipient + '; recipients can ACK to drain it.');
      return { kind: 'allow' };
    } };
  }
  private pendingFor(recipient: string): number {
    return Number((this.database.get(
      'SELECT (SELECT COUNT(*) FROM messages WHERE recipient=? AND processed_at IS NULL)' +
      ' + (SELECT COUNT(*) FROM room_deliveries WHERE recipient=? AND processed_at IS NULL) AS n',
      recipient, recipient) as { n?: number } | undefined)?.n ?? 0);
  }
  private identityStage(): GateStage {
    return { id: 'identity.binding', phase: 10, fail: 'closed',
      check: ({ request, context }) => identityVerdict(request.op, context.authority) };
  }
  private qualityStage(): GateStage {
    return { id: 'quality.alignment', phase: 40, fail: 'open-recorded',
      check: ({ request, context }) => applyExternal(context.external?.['quality.alignment'], context,
        { stage: 'quality.alignment', subjectDigest: digest({ op: request.op, actor: context.actor, request }),
          fail: 'open-recorded' }) };
  }
  private recordGate(decision: GateRecord): void {
    this.database.run(GATE_DECISION_INSERT, decision.actor, decision.stage, decision.verdict, decision.code,
      decision.reason, decision.op, decision.requestId, decision.subjectDigest, decision.at);
  }

  read(actor: string, request: RoomRead): RoomReadResult {
    const room = this.room(request.room);
    this.requireReadable(room, actor);
    type Row = { seq?: number; id?: string; sender?: string; conversation?: string;
      correlation?: string | null; body?: string; created_at?: number };
    // Pillar 3 (3a): with unreadOnly the durable cursor replaces the caller's after, and this
    // read advances it. That write is read-side bookkeeping — a read stays off the gate — and it
    // is monotonic (MAX), so a re-read or a stale caller can never rewind the position.
    const after = request.unreadOnly ? this.cursor(room.id, actor) : request.after;
    const rows = this.database.all('SELECT seq,id,sender,conversation,correlation,body,created_at' +
      ' FROM room_messages WHERE room=? AND seq>? ORDER BY seq LIMIT ?',
      room.id, after, request.limit + 1) as Row[];
    const window = rows.slice(0, request.limit);
    if (request.unreadOnly && window.length) this.advanceCursor(room.id, actor, Number(window.at(-1)?.seq ?? after));
    return { ok: true, items: window.map(row => ({ id: String(row.id), sequence: Number(row.seq),
      sender: String(row.sender), conversationId: String(row.conversation),
      correlationId: row.correlation == null ? null : String(row.correlation),
      body: String(row.body), createdAt: Number(row.created_at) })),
    next: rows.length > request.limit ? Number(window.at(-1)?.seq ?? 0) : null };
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
    type PendingRow = { id?: string; sequence?: number; room?: string; sender?: string; conversation?: string;
      correlation?: string | null; body?: string; created_at?: number };
    const rows = this.database.all('SELECT d.message AS id, m.seq AS sequence, m.room, m.sender, m.conversation,' +
      ' m.correlation, m.body, m.created_at FROM room_deliveries d' +
      ' JOIN room_messages m ON m.id=d.message' +
      ' WHERE d.recipient=? AND d.processed_at IS NULL ORDER BY d.rowid LIMIT ?', actor, limit) as PendingRow[];
    return rows.map(row => ({ id: String(row.id), sequence: Number(row.sequence), room: String(row.room), sender: String(row.sender),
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
    requireThat(row, 'ROOM_NOT_FOUND', 'Unknown room id. Use a room id from org.teams[].room.id, not a team name.');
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
  /** The ONE access rule for room reads: active member, active read grant, or the owner. */
  private requireReadable(room: RoomRow, actor: string): void {
    requireThat(this.member(room.team, actor) || this.isOwner(actor) || this.reader(room.id, actor), 'ROOM_NOT_GRANTED',
      'Room exists, but this identity has no active membership or room read grant. ' +
      'A grant is announced by a control message in inbox/now.pendingMessages; ACK it and retry. ' +
      'Use org.teams[].room.id for room ids; team names are not room ids.');
  }
  /**
   * Pillar 3 (3c): cheap re-orientation. DETERMINISTIC and BOUNDED — pure SQL over real
   * room_messages rows, no model, no compact provider, no network — so the same room state always
   * yields the same digest and no value is ever invented: `preview` is a literal prefix of the
   * stored body. Same access rule as read, off the gate, and it never advances the 3a cursor.
   * `recent` is ordered oldest-first among the last N, matching room.read's seq order.
   */
  digest(actor: string, request: RoomDigest): RoomDigestResult {
    const room = this.room(request.room);
    this.requireReadable(room, actor);
    const participants = this.database.all('SELECT DISTINCT sender FROM room_messages WHERE room=?' +
      ' ORDER BY sender LIMIT ?', room.id, ROOM_DIGEST_PARTICIPANTS).map(row => String(row.sender));
    const messageCount = Number(this.database.get(
      'SELECT COUNT(*) AS n FROM room_messages WHERE room=?', room.id)!.n);
    const unread = Number(this.database.get('SELECT COUNT(*) AS n FROM room_messages' +
      ' WHERE room=? AND seq>?', room.id, this.cursor(room.id, actor))!.n);
    const recent = this.database.all('SELECT sender, body, created_at FROM room_messages' +
      ' WHERE room=? ORDER BY seq DESC LIMIT ?', room.id, ROOM_DIGEST_RECENT)
      .map(row => ({ sender: String(row.sender), at: Number(row.created_at),
        preview: String(row.body).slice(0, ROOM_DIGEST_PREVIEW) })).reverse();
    return RoomDigestResultSchema.parse({ ok: true, participants, messageCount, unread, recent });
  }
  /** This member's durable read position in one room; 0 until the first unreadOnly read. */
  private cursor(room: string, actor: string): number {
    const row = this.database.get('SELECT seq FROM room_cursors WHERE room=? AND agent=?', room, actor) as
      { seq?: number } | undefined;
    return Number(row?.seq ?? 0);
  }
  /** Monotonic and idempotent: MAX keeps a later position even if an older one is offered. */
  private advanceCursor(room: string, actor: string, seq: number): void {
    this.database.run('INSERT INTO room_cursors(room,agent,seq,updated_at) VALUES(?,?,?,?)' +
      ' ON CONFLICT(room,agent) DO UPDATE SET seq=MAX(seq,excluded.seq), updated_at=excluded.updated_at',
      room, actor, seq, Date.now());
  }
  /**
   * Pillar 3 (3a): per-room unread counts for every room this identity can read (active member,
   * active read grant, or the owner), so an agent can skip rooms with nothing new. Bounded by
   * limit and empty when caught up, so a settled inbox adds nothing to the view.
   */
  unreadByRoom(actor: string, limit = 20): Array<{ room: string; unread: number }> {
    const rows = this.database.all(
      'SELECT r.id AS room, COUNT(m.seq) AS unread FROM rooms r' +
      ' JOIN room_messages m ON m.room=r.id AND m.seq > COALESCE(' +
      '  (SELECT c.seq FROM room_cursors c WHERE c.room=r.id AND c.agent=?), 0)' +
      ' WHERE (EXISTS (SELECT 1 FROM team_members t WHERE t.team=r.team AND t.agent=? AND t.left_at IS NULL)' +
      '  OR EXISTS (SELECT 1 FROM room_readers g WHERE g.room=r.id AND g.agent=? AND g.revoked_at IS NULL)' +
      '  OR ?) GROUP BY r.id ORDER BY r.id LIMIT ?',
      actor, actor, actor, this.isOwner(actor) ? 1 : 0, limit) as Array<{ room?: string; unread?: number }>;
    return rows.map(row => ({ room: String(row.room), unread: Number(row.unread) }));
  }
  private isOwner(actor: string): boolean {
    return findAgent(this.policy, actor).role === this.policy.humanFacingRole;
  }
  private canAdmin(actor: string, team: string): boolean {
    const row = this.database.get('SELECT created_by FROM teams WHERE id=?', team) as
      { created_by?: string } | undefined;
    return actor === row?.created_by || this.isOwner(actor);
  }
  private hasRequested(agent: string, room: string): boolean {
    for (const row of this.database.all('SELECT result FROM room_operations WHERE actor=?', agent) as
      Array<{ result?: string }>) {
      try {
        const result = JSON.parse(String(row.result ?? '{}')) as { op?: string; room?: string };
        if (result.op === 'room.request' && result.room === room) return true;
      } catch { /* ignore historical malformed receipt */ }
    }
    return false;
  }
  private notifyControl(recipient: string, conversation: string, correlation: string, body: string): void {
    const pending = Number((this.database.get('SELECT COUNT(*) AS n FROM messages' +
      ' WHERE processed_at IS NULL AND sender=?', CONTROL_SENDER) as { n?: number } | undefined)?.n ?? 0);
    requireThat(pending < CONTROL_CAPACITY, 'LIMIT',
      'Control notification capacity reached; ACK existing control mail before retrying.');
    this.database.run('INSERT INTO messages(id,sender,recipient,conversation,correlation,body,created_at)' +
      ' VALUES(?,?,?,?,?,?,?)', randomUUID(), CONTROL_SENDER, recipient, conversation, correlation, body, Date.now());
  }
  private notifyAccess(agent: string, room: string, team: string, granted: boolean): void {
    const action = granted ? 'granted' : 'revoked';
    const body = 'Room access ' + action + ' for team ' + team + ', room ' + room + '. ' +
      (granted ? 'whoami.rooms now includes it. ' : 'whoami.rooms no longer includes it. ') +
      'ACK this control message after reading it.';
    this.notifyControl(agent, 'control-room-access-' + room, room, body);
  }
  private adminReplay(actor: string, request: RoomGrant | RoomRevoke | RoomRequest) {
    const prior = this.database.get('SELECT digest,result FROM room_operations WHERE actor=? AND request_id=?',
      actor, request.requestId) as { digest?: string; result?: string } | undefined;
    if (!prior) return undefined;
    requireThat(prior.digest === digest(request), 'CONFLICT',
      'Request ID already has different canonical input.');
    try { return JSON.parse(String(prior.result)); }
    catch { throw new ManifoldError('STORAGE_UNAVAILABLE', 'Corrupt room receipt; preserve history.'); }
  }
  private adminRecord(actor: string, request: RoomGrant | RoomRevoke | RoomRequest, result: unknown): void {
    this.database.run('INSERT INTO room_operations(actor,request_id,digest,result,message_id) VALUES(?,?,?,?,?)',
      actor, request.requestId, digest(request), JSON.stringify(result), '');
  }
}

/** Create/reopen a team room; used by compose and team.room. */
export function openTeamRoom(database: Database, teamId: string): { id: string; closedAt: number | null } {
  const team = database.get('SELECT id,state FROM teams WHERE id=?', teamId) as
    { id?: string; state?: string } | undefined;
  requireThat(team, 'INVALID_REQUEST', 'Unknown team.');
  requireThat(team.state !== 'retired' && team.state !== 'archived', 'CONFLICT',
    'Cannot open a room for a retired or archived team.');
  const existing = database.get('SELECT id FROM rooms WHERE team=?', teamId) as { id?: string } | undefined;
  if (existing) {
    database.run('UPDATE rooms SET closed_at=NULL WHERE team=?', teamId);
    return { id: String(existing.id), closedAt: null };
  }
  const id = randomUUID();
  database.run('INSERT INTO rooms(id,team,created_at) VALUES(?,?,?)', id, teamId, Date.now());
  return { id, closedAt: null };
}

/** Close a team room without deleting history; idempotent. */
export function closeTeamRoom(database: Database, teamId: string): { id: string; closedAt: number | null } | null {
  const room = database.get('SELECT id FROM rooms WHERE team=?', teamId) as { id?: string } | undefined;
  if (!room) return null;
  const at = Date.now();
  database.run('UPDATE rooms SET closed_at=COALESCE(closed_at,?) WHERE team=?', at, teamId);
  const row = database.get('SELECT closed_at FROM rooms WHERE team=?', teamId) as { closed_at?: number } | undefined;
  return { id: String(room.id), closedAt: Number(row?.closed_at ?? at) };
}

export function roomSummary(database: Database, teamId: string): { id: string; closedAt: number | null } | null {
  const row = database.get('SELECT id,closed_at FROM rooms WHERE team=?', teamId) as
    { id?: string; closed_at?: number | null } | undefined;
  return row ? { id: String(row.id), closedAt: row.closed_at == null ? null : Number(row.closed_at) } : null;
}
