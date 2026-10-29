import { randomUUID } from 'node:crypto';
import { Database } from './database.ts';
import { INBOX_QUERY, OUTBOX_QUERY, OBSERVATION_QUERY, REVISION_QUERY } from './schema.ts';
import { CONTROL_SENDER, canSend, digest, findAgent, permitSend, projectRoot } from '../policy.ts';
import { loadActiveConfiguration } from '../loader/index.ts';
import { ensureOrgSchema, OrgStorage, prepareOrgSchema } from './org/index.ts';
import type { TeamsBlueprint, Expectation, Launcher, PaneProvider, SessionTerminator } from '../types/org.ts';
import type { Limits } from '../types/limits.ts';
import { ManifoldError, requireThat } from '../errors.ts';
import { BindingSchema, MessageRowSchema, ReceiptSchema, ReleaseRequestSchema, ReleaseResultSchema } from '../types/storage.ts';
import { seatAgents } from './seats.ts';
import { processIsAlive, processStartMs } from '../process.ts';
import { RELEASES_SCHEMA } from './releases.ts';
import { RoomService } from './rooms.ts';
import { pruneMessages } from './retention.ts';
import type { Binding, ReleaseResult } from '../types/storage.ts';
import { MessageSchema, MutationResultSchema, RequestSchema } from '../types/protocol.ts';
import { helpFor } from '../types/help.ts';
import { doctorReport } from '../doctor.ts';
import type { Ack, Message, MutationResult, OrgMutationResult, Send } from '../types/protocol.ts';

// Assignment/rework notices are system control traffic: the reserved control sender is a
// non-agent identity, so peer sends cannot forge it. Control mail is exempt from peer
// routing and uses its own bounded budget instead of the 64-message peer budget.
const PEER_CAPACITY = 64;
const CONTROL_CAPACITY = 64;
const AUTHORITY_MUTATIONS = new Set<string>([
  'team.compose', 'team.scale', 'team.drain', 'team.retire', 'team.archive',
  'team.launch', 'team.reconcile', 'team.room',
  'room.grant', 'room.revoke',
  'task.create', 'task.deps', 'feature.plan', 'dispatch',
  'assign', 'report', 'finalize', 'complete', 'fail', 'assignment.close',
]);
const PEER_PENDING = 'SELECT COUNT(*) AS n FROM messages WHERE processed_at IS NULL AND sender<>?';
const CONTROL_PENDING = 'SELECT COUNT(*) AS n FROM messages WHERE processed_at IS NULL AND sender=?';
// Mirrors transport.connectionOptions' server refinement; keep them in sync.
const serverReference = (value: string): boolean => {
  const servers = value.split(',').map(s => s.trim());
  return servers.length <= 8 && servers.every(s => {
    try {
      const u = new URL(s.includes('://') ? s : 'nats://' + s);
      return ['nats:', 'tls:'].includes(u.protocol) && Boolean(u.hostname) && !u.username && !u.password &&
        !u.search && !u.hash && (!u.pathname || u.pathname === '/');
    } catch { return false; }
  });
};
// Coordinator retirement audit: append-only, distinct from the operator release table.
const COORDINATOR_RELEASES_SCHEMA = `
CREATE TABLE IF NOT EXISTS coordinator_releases (
  agent TEXT NOT NULL, attempt TEXT NOT NULL, team TEXT NOT NULL,
  released_by TEXT NOT NULL, request_id TEXT NOT NULL, reason TEXT, at INTEGER NOT NULL,
  PRIMARY KEY(agent, request_id)
) STRICT;
CREATE INDEX IF NOT EXISTS coordinator_releases_team ON coordinator_releases(team,at);
CREATE TRIGGER IF NOT EXISTS immutable_coordinator_releases BEFORE UPDATE ON coordinator_releases
BEGIN SELECT RAISE(ABORT,'immutable coordinator release audit'); END;
CREATE TRIGGER IF NOT EXISTS retain_coordinator_releases BEFORE DELETE ON coordinator_releases
BEGIN SELECT RAISE(ABORT,'retained coordinator release audit'); END;
`;

export class Store {
  readonly root: string;
  readonly policy;
  readonly policyHash: string;
  readonly teamsBlueprint: TeamsBlueprint | undefined;
  readonly teamsBlueprintHash: string;
  readonly limits: Limits;
  private ackedSincePrune = 0;
  readonly limitsHash: string;
  readonly database: Database;
  readonly org: OrgStorage;
  readonly rooms: RoomService;
  constructor(root: string, options?: {
    launcher?: Launcher; paneProvider?: PaneProvider; terminator?: SessionTerminator;
    launchEnv?: Readonly<Record<string, string>>; servers?: string;
  }) {
    if (options?.servers !== undefined) requireThat(options.servers.length <= 32768 && serverReference(options.servers),
      'TRANSPORT_DEGRADED', 'Use non-secret NATS endpoints without userinfo, query or fragment.');
    const [major, minor] = process.versions.node.split('.').map(Number);
    requireThat(major === 24 && minor >= 9, 'INVALID_REQUEST', 'Manifold requires Node 24.x >=24.9.');
    this.root = projectRoot(root);
    const configuration = loadActiveConfiguration(this.root);
    this.policy = configuration.manifest;
    this.policyHash = configuration.policyDigest;
    this.teamsBlueprint = configuration.teams;
    this.teamsBlueprintHash = configuration.blueprintDigest;
    this.limits = configuration.limits;
    this.limitsHash = configuration.limitsDigest;
    prepareOrgSchema(this.root, this.policy.projectId, this.policyHash, this.teamsBlueprintHash, this.limitsHash);
    this.database = new Database(this.root, this.policy.projectId, this.policyHash, this.limitsHash);
    ensureOrgSchema(this.database, this.teamsBlueprintHash);
    this.rooms = new RoomService(this.database, this.policy, this.limits);
    // Adopt the running human-facing role only while it is still unknown, so a later
    // rebind can never move the owner channel silently. Read first: a no-op UPDATE still
    // opens a write transaction, which made every activation wait on (and lose to) any
    // concurrent writer.
    const adopted = this.database.get("SELECT human_role FROM metadata WHERE singleton=1") as { human_role?: string } | undefined;
    if (adopted && !adopted.human_role) {
      try {
        this.database.run("UPDATE metadata SET human_role=? WHERE singleton=1 AND human_role=''",
          this.policy.humanFacingRole);
      } catch (error) {
        // The one write activation still makes: a contended first adoption reports BUSY
        // instead of a raw SQLite error, and the half-built store releases its handle.
        // Any other failure (an aborted trigger, a corrupt row) keeps its own diagnosis.
        this.database.close();
        // Classify by SQLite result code (5 = BUSY, 6 = LOCKED), never by message text.
        // Extended result codes keep the primary code in the low byte.
        const code = Number((error as { errcode?: number })?.errcode ?? 0) & 0xff;
        if (code === 5 || code === 6)
          throw new ManifoldError('BUSY', 'Could not record the human-facing role; retry activation.');
        throw new ManifoldError('STORAGE_UNAVAILABLE',
          'Could not record the human-facing role: ' + String((error as Error)?.message ?? error));
      }
    }
    this.database.db.exec(RELEASES_SCHEMA + COORDINATOR_RELEASES_SCHEMA);
    // Steady state is one read; a write happens only when the table is over the cap.
    this.pruneStoredMessages();
    this.rooms.prune();
    const serverKey = this.policy.connection.serversEnv;
    const serverValue = options?.servers ?? process.env[serverKey];
    const launchEnv = options?.launchEnv ?? (serverValue ? { [serverKey]: serverValue } : undefined);
    this.org = new OrgStorage(this.database, this.root, this.policy, this.teamsBlueprint, this.teamsBlueprintHash,
      this.limits,
      options?.launcher, options?.paneProvider, options?.terminator, launchEnv,
      (actor, assignee, assignment, now, rationale) => this.notifyAssignment(actor, assignee, assignment, now, rationale));
  }
  // The human-facing identity may exceed the ceiling by the declared reserve, and
  // nobody else may consume it: a saturated pool must never lock the owner out.
  private attemptCeiling(agentId?: string): number {
    const reserved = agentId !== undefined && findAgent(this.policy, agentId).role === this.policy.humanFacingRole
      ? this.limits.reservedAttempts : 0;
    return this.limits.maxActiveAttempts + reserved;
  }
  private pruneStoredMessages(): void {
    const max = Number((this.limits as { maxStoredMessages?: number }).maxStoredMessages ?? 200_000);
    const processed = Number((this.database.get(
      'SELECT COUNT(*) AS n FROM messages WHERE processed_at IS NOT NULL') as { n: number }).n);
    if (processed > max) pruneMessages(this.database, max);
  }
  // Configuration files must always match the database before any operation. This is
  // distinct from the in-memory policy: after a rebind, an old Store intentionally holds
  // the prior policy while the database and active files hold the new generation.
  private currentPolicy(): void {
    const current = loadActiveConfiguration(this.root);
    requireThat(current.policyDigest === this.policyHash && current.blueprintDigest === this.teamsBlueprintHash &&
      current.limitsDigest === this.limitsHash,
      'STALE_POLICY', 'Configuration changed; stop and reconcile before reload.');
  }
  // One query checks the live attempt and the active metadata. Configuration files must
  // always match storage; the in-memory policy may intentionally be one generation old.
  private guardState(binding: Binding): { attemptGeneration: number; activeGeneration: number } {
    BindingSchema.parse(binding);
    findAgent(this.policy, binding.agentId);
    const current = loadActiveConfiguration(this.root);
    const row = this.database.get(
      'SELECT a.policy_generation AS attempt_generation, m.policy AS policy, m.blueprint AS blueprint,' +
      ' m.limits AS limits, m.policy_generation AS active_generation FROM attempts a CROSS JOIN metadata m' +
      ' WHERE a.id=? AND a.agent=? AND a.session=? AND a.ended_at IS NULL AND m.singleton=1',
      binding.attemptId, binding.agentId, binding.sessionId) as
      | { attempt_generation?: number; policy?: string; blueprint?: string; limits?: string; active_generation?: number }
      | undefined;
    requireThat(row, 'STALE_ATTEMPT', 'Attempt is no longer the live binding.');
    requireThat(current.policyDigest === String(row.policy ?? '') &&
      current.blueprintDigest === String(row.blueprint ?? '') &&
      current.limitsDigest === String(row.limits ?? ''),
      'STALE_POLICY', 'Configuration changed; stop and reconcile before reload.');
    return { attemptGeneration: Number(row.attempt_generation ?? 0), activeGeneration: Number(row.active_generation ?? 0) };
  }
  // Guard the live binding and current configuration without requiring the in-memory
  // policy to equal the active one. Old-generation sessions keep messaging and reads.
  private guard(binding: Binding): number { return this.guardState(binding).attemptGeneration; }
  // Authority is the only thing a rebind revokes from a live old-generation session.
  private authorityGuard(binding: Binding): void {
    const state = this.guardState(binding);
    requireThat(state.attemptGeneration === state.activeGeneration, 'STALE_POLICY',
      'This session is pinned to policy generation ' + state.attemptGeneration + ' but generation ' +
      state.activeGeneration + ' is active; restart the session to receive its authority.');
  }
  bind(agentId: string, sessionId: string): Binding {
    const binding = BindingSchema.parse({ agentId, sessionId, attemptId: randomUUID() });
    return this.database.transaction(() => {
      this.currentPolicy(); findAgent(this.policy, agentId);
      const live = this.database.get(
        'SELECT id,session,pid,pid_started_at FROM attempts WHERE agent=? AND ended_at IS NULL', agentId) as
        | { id: string; session: string; pid?: number | null; pid_started_at?: number | null }
        | undefined;
      if (live) {
        const pid = live.pid === null || live.pid === undefined ? null : Number(live.pid);
        const startedAt = live.pid_started_at === null || live.pid_started_at === undefined
          ? null : Number(live.pid_started_at);
        // A reloaded extension keeps the same Pi session and must reclaim its own
        // attempt. Refresh its process identity so a later session cannot mistake
        // the old pid for a live binding. Refuse if another live process holds the
        // same session id.
        if (String(live.session) === sessionId) {
          requireThat(pid === null || pid === process.pid || !processIsAlive(pid, startedAt), 'CONFLICT',
            'This session is already bound by another live process; reconcile before retrying.');
          this.database.run('UPDATE attempts SET pid=?,pid_started_at=? WHERE id=? AND ended_at IS NULL',
            process.pid, processStartMs(process.pid), live.id);
          return BindingSchema.parse({ agentId, sessionId, attemptId: String(live.id) });
        }
        // A new session may reclaim only a definitively dead process.
        requireThat(pid !== null && !processIsAlive(pid, startedAt), 'CONFLICT',
          'Agent already bound; reconcile its old attempt before retrying.');
        // The recorded process is gone. End its attempt and retain an append-only
        // reason; this is not a peer release and does not affect another agent.
        const at = Date.now();
        this.database.run('UPDATE attempts SET ended_at=? WHERE id=? AND ended_at IS NULL', at, live.id);
        this.database.run('INSERT OR IGNORE INTO releases(agent,attempt,released_by,request_id,reason,at) VALUES(?,?,?,?,?,?)',
          agentId, live.id, 'startup-reaper', 'reap-' + live.id,
          'Previous process was not alive at bind.', at);
      }
      // Binding consumes this agent's own held seat (its launched row), so the projection
      // excludes it while still counting every other live, in-flight or uncertain seat.
      const seats = seatAgents(this.database);
      seats.delete(agentId);
      requireThat(seats.size < this.attemptCeiling(agentId), 'LIMIT', 'Active-attempt limit reached.');
      const generation = Number((this.database.get(
        'SELECT policy_generation FROM metadata WHERE singleton=1') as { policy_generation?: number }).policy_generation ?? 0);
      this.database.run('INSERT INTO attempts(id,agent,session,started_at,policy_generation,pid,pid_started_at) VALUES(?,?,?,?,?,?,?)',
        binding.attemptId, agentId, sessionId, Date.now(), generation, process.pid, processStartMs(process.pid));
      return binding;
    });
  }
  // Trusted lifecycle/operator API only; never exposed as a peer tool operation.
  release(binding: Binding): void {
    BindingSchema.parse(binding);
    this.database.run('UPDATE attempts SET ended_at=? WHERE id=? AND agent=? AND session=? AND ended_at IS NULL',
      Date.now(), binding.attemptId, binding.agentId, binding.sessionId);
  }
  // Operator-only recovery for a crashed session. Never a peer/tool operation: it ends exactly one
  // agent's live attempt, records an append-only audit row and is idempotent per attempt.
  // It never expires other agents and never changes the maxActiveAttempts limit.
  releaseAgent(input: unknown): ReleaseResult {
    const request = ReleaseRequestSchema.parse(input);
    return this.database.transaction(() => {
      this.currentPolicy();
      findAgent(this.policy, request.agentId);
      const live = this.database.get('SELECT id FROM attempts WHERE agent=? AND ended_at IS NULL', request.agentId);
      if (!live) {
        const prior = this.database.get(
          "SELECT * FROM releases WHERE agent=? AND released_by='operator' ORDER BY at DESC LIMIT 1", request.agentId);
        requireThat(prior, 'STALE_ATTEMPT', 'No live attempt for this agent; nothing to reconcile.');
        return ReleaseResultSchema.parse({ ok: true, agent: prior.agent, attempt: prior.attempt,
          requestId: prior.request_id, at: Number(prior.at), reason: prior.reason ?? undefined, replay: true });
      }
      const requestId = 'release-' + String(live.id), at = Date.now();
      this.database.run('UPDATE attempts SET ended_at=? WHERE id=? AND agent=? AND ended_at IS NULL',
        at, live.id, request.agentId);
      this.database.run('INSERT INTO releases(agent,attempt,released_by,request_id,reason,at) VALUES(?,?,?,?,?,?)',
        request.agentId, live.id, 'operator', requestId, request.reason ?? null, at);
      const row = this.database.get('SELECT * FROM releases WHERE agent=? AND request_id=?', request.agentId, requestId)!;
      return ReleaseResultSchema.parse({ ok: true, agent: row.agent, attempt: row.attempt, requestId: row.request_id,
        at: Number(row.at), reason: row.reason ?? undefined, replay: false });
    });
  }
  private replay(actor: string, request: Send | Ack): MutationResult | undefined {
    const raw = this.database.get('SELECT digest,result FROM operations WHERE actor=? AND request_id=?', actor, request.requestId);
    if (!raw) return undefined;
    const receipt = ReceiptSchema.safeParse(raw);
    requireThat(receipt.success, 'STORAGE_UNAVAILABLE', 'Invalid durable receipt; refuse mutation and inspect storage.');
    requireThat(receipt.data.digest === digest(request), 'CONFLICT', 'Request ID already has different canonical input.');
    try { return MutationResultSchema.parse(JSON.parse(receipt.data.result)); }
    catch { throw new ManifoldError('STORAGE_UNAVAILABLE', 'Corrupt durable result; refuse replay and preserve history.'); }
  }
  private record(actor: string, request: Send | Ack, result: MutationResult): MutationResult {
    this.database.run('INSERT INTO operations VALUES(?,?,?,?,?)', actor, request.requestId, digest(request),
      result.messageId, JSON.stringify(result));
    return result;
  }
  private send(binding: Binding, request: Send): MutationResult {
    return this.database.transaction(() => {
      this.guard(binding); permitSend(this.policy, binding.agentId, request.to);
      const replay = this.replay(binding.agentId, request);
      if (replay) return replay;
      const pending = Number(this.database.get(PEER_PENDING, CONTROL_SENDER)!.n);
      requireThat(pending < PEER_CAPACITY, 'LIMIT', 'Peer inbox capacity reached; recipients can still ACK to drain it.');
      const id = randomUUID();
      const inserted = this.database.run(
        'INSERT INTO messages(id,sender,recipient,conversation,correlation,body,created_at) VALUES(?,?,?,?,?,?,?)',
        id, binding.agentId, request.to, request.conversationId, request.correlationId ?? null, request.body, Date.now());
      return this.record(binding.agentId, request, { accepted: true, op: 'send', messageId: id, sequence: Number(inserted.lastInsertRowid) });
    });
  }
  // Assignment acceptance reuses the durable message attention path: this insert
  // commits with the assignment and the recipient's existing pump observes it.
  private notifyAssignment(actor: string, assignee: string, assignment: string, now: number, rationale?: string): void {
    const pending = Number(this.database.get(CONTROL_PENDING, CONTROL_SENDER)!.n);
    requireThat(pending < CONTROL_CAPACITY, 'LIMIT', 'Control notification capacity reached; recipients can still ACK to drain it.');
    const heading = rationale === undefined
      ? 'Assignment ' + assignment + ' assigned by ' + actor + '.'
      : 'Assignment ' + assignment + ' rework requested by ' + actor + '. Rationale: ' + rationale;
    this.database.run(
      'INSERT INTO messages(id,sender,recipient,conversation,correlation,body,created_at) VALUES(?,?,?,?,?,?,?)',
      randomUUID(), CONTROL_SENDER, assignee, 'control-assignment-' + assignment, assignment,
      heading + ' Read org.assignments for goal, acceptance and nextAction.', now);
  }
  private ack(binding: Binding, request: Ack): MutationResult {
    return this.database.transaction(() => {
      this.guard(binding);
      const roomAck = this.rooms.ack(binding.agentId, request);
      if (roomAck) return roomAck;
      const row = this.database.get('SELECT seq,recipient FROM messages WHERE id=?', request.messageId);
      requireThat(row?.recipient === binding.agentId, 'DENIED', 'Only the exact message recipient can acknowledge.');
      const replay = this.replay(binding.agentId, request);
      if (replay) return replay;
      this.database.run('UPDATE messages SET processed_at=COALESCE(processed_at,?) WHERE id=?', Date.now(), request.messageId);
      return this.record(binding.agentId, request, { accepted: true, op: 'ack', messageId: request.messageId, sequence: Number(row.seq) });
    });
  }
  private message(raw: unknown): Message {
    const row = MessageRowSchema.parse(raw);
    return MessageSchema.parse({
      id: row.id, sequence: row.seq, projectId: this.policy.projectId, sender: row.sender,
      recipient: row.recipient, conversationId: row.conversation, correlationId: row.correlation,
      body: row.body, kind: 'note', createdAt: row.created_at, publishedAt: row.published_at,
      observedAt: row.observed_at, processedAt: row.processed_at,
    });
  }
  private validateRequestShape(input: unknown): void {
    if (!input || typeof input !== 'object' || Array.isArray(input) || !('op' in input)) return;
    const op = (input as { op?: unknown }).op;
    if (typeof op !== 'string') return;
    let help;
    try { help = helpFor(op); } catch { throw new ManifoldError('INVALID_REQUEST', 'Unknown op "' + op + '". Call help for the operation list.'); }
    if (!('required' in help)) return;
    const allowed = Object.keys(help.fields ?? {});
    const unknown = Object.keys(input).filter(key => key !== 'op' && !allowed.includes(key));
    if (unknown.length) throw new ManifoldError('INVALID_REQUEST',
      'Invalid op ' + op + ': unsupported field(s) ' + unknown.join(', ') + '. Allowed: ' + allowed.join(', ') + '.');
    const missing = help.required.filter(field => !Object.hasOwn(input, field));
    if (missing.length) throw new ManifoldError('INVALID_REQUEST',
      'Invalid op ' + op + ': missing required field(s) ' + missing.join(', ') + '.');
  }
  execute(binding: Binding, input: unknown) {
    if (input && typeof input === 'object' && !Array.isArray(input) &&
        (input as { op?: unknown }).op === 'org.phases' && !Object.hasOwn(input, 'assignment'))
      throw new ManifoldError('INVALID_REQUEST',
        'org.phases requires a phase assignment id; this is a read, not a send. Call help for org.phases.');
    this.validateRequestShape(input);
    const request = RequestSchema.parse(input);
    // One canonical evidence encoding: objects are stringified once, here, before idempotency
    // records or phase writes see them; a string keeps its exact bytes.
    if ('evidence' in request && request.evidence && typeof request.evidence === 'object')
      (request as { evidence?: unknown }).evidence = JSON.stringify(request.evidence);
    if (request.op === 'help') return { ok: true, ...helpFor(request.for) };
    if (request.op === 'diagnose') return { ok: true, ...doctorReport(this.root) };
    if (request.op === 'room.grant' || request.op === 'room.revoke' || request.op === 'room.request') {
      if (request.op === 'room.grant' || request.op === 'room.revoke') this.authorityGuard(binding);
      else this.guard(binding);
      const result = request.op === 'room.grant'
        ? this.rooms.grant(binding.agentId, request)
        : request.op === 'room.revoke' ? this.rooms.revoke(binding.agentId, request)
          : this.rooms.request(binding.agentId, request);
      return { ok: true, result };
    }
    if (request.op === 'room.post') {
      this.guard(binding);
      return { ok: true, result: this.rooms.post(binding.agentId, request) };
    }
    if (request.op === 'room.read') {
      this.guard(binding);
      return this.rooms.read(binding.agentId, request);
    }
    if (request.op === 'send' || request.op === 'ack') {
      const result = request.op === 'send' ? this.send(binding, request) : this.ack(binding, request);
      let delivery: Record<string, unknown>;
      try {
        const row = this.database.get('SELECT published_at,observed_at,processed_at FROM messages WHERE id=?', result.messageId)!;
        delivery = { publishedAt: row.published_at, observedAt: row.observed_at, processedAt: row.processed_at };
      } catch {
        // Acceptance already committed. Never disguise a subsequent metadata failure
        // as "nothing happened", and never fabricate publication/receipt timestamps.
        delivery = { unavailable: true };
      }
      // Retention is housekeeping: it must never change the ack result. Prune in bounded
      // batches every 1000 acks (and at activation), only over the cap.
      if (request.op === 'ack' && ++this.ackedSincePrune >= 1000) {
        this.ackedSincePrune = 0;
        try { this.pruneStoredMessages(); } catch { /* the ack above already committed */ }
      }
      return { ok: true, result, delivery };
    }
    if (request.op !== 'status' && request.op !== 'peers' && request.op !== 'inbox' && request.op !== 'history' && request.op !== 'now') {
      if (AUTHORITY_MUTATIONS.has(request.op)) this.authorityGuard(binding);
      else this.guard(binding);
      const result = this.org.execute(binding.agentId, request);
      const finished = this.org.finishLaunches(result as typeof result & { ok: true; result?: OrgMutationResult });
      return 'fields' in request && request.fields ? this.project(finished, request.fields) : finished;
    }
    this.guard(binding);
    if (request.op === 'now') {
      const who = this.org.execute(binding.agentId, { op: 'whoami' }) as { ok: true } & Record<string, unknown>;
      let page: { ok: true; items: unknown[]; next: string | null };
      try { page = this.org.execute(binding.agentId, { op: 'org.assignments', limit: 20, scope: 'project' }) as
        { ok: true; items: unknown[]; next: string | null }; }
      catch (error) {
        if (!(error instanceof ManifoldError) || error.code !== 'DENIED') throw error;
        page = this.org.execute(binding.agentId, { op: 'org.assignments', limit: 20, scope: 'self' }) as
          { ok: true; items: unknown[]; next: string | null };
      }
      const { ok: _ok, ...identity } = who;
      const pending = Number(this.database.get('SELECT COUNT(*) AS n FROM messages INDEXED BY inbox_pending WHERE recipient=? AND processed_at IS NULL', binding.agentId)!.n);
      const pendingMessages = this.database.all(
        'SELECT id, sender, conversation, created_at FROM messages INDEXED BY inbox_pending' +
        ' WHERE recipient=? AND processed_at IS NULL ORDER BY seq LIMIT 5', binding.agentId)
        .map(row => ({ id: row.id, sender: row.sender, conversationId: row.conversation,
          kind: 'note', createdAt: row.created_at }));
      const pendingRooms = this.rooms.pending(binding.agentId, 5);
      return { ok: true, whoami: identity, assignments: page.items, next: page.next,
        pending: pending + this.rooms.pendingCount(binding.agentId), pendingMessages, pendingRooms };
    }
    if (request.op === 'status') return { ok: true, projectId: this.policy.projectId, binding,
      pending: Number(this.database.get('SELECT COUNT(*) AS n FROM messages INDEXED BY inbox_pending WHERE recipient=? AND processed_at IS NULL', binding.agentId)!.n)
        + this.rooms.pendingCount(binding.agentId) };
    if (request.op === 'peers') {
      const registered = new Set(this.database.all('SELECT agent FROM attempts WHERE ended_at IS NULL').map(row => row.agent));
      const ordered = this.policy.agents.filter(a => !request.after || a.id > request.after)
        .sort((a, b) => a.id < b.id ? -1 : 1).slice(0, request.limit + 1);
      return this.project({ ok: true, items: ordered.slice(0, request.limit).map(a => {
        const canSendTo = canSend(this.policy, binding.agentId, a.id);
        const canReceiveFrom = canSend(this.policy, a.id, binding.agentId);
        return { ...a, canSend: canSendTo, canReceive: canReceiveFrom,
          canSendTo, canReceiveFrom, bindingRegistered: registered.has(a.id) };
      }), next: ordered.length > request.limit ? ordered[request.limit - 1].id : null }, request.fields);
    }
    const { after, limit } = request;
    const peer = request.op === 'history' ? request.peer : undefined;
    if (peer) findAgent(this.policy, peer);
    let rows = this.database.all(request.op === 'inbox'
      ? INBOX_QUERY
      : 'SELECT * FROM messages WHERE recipient=? AND seq>? ORDER BY seq LIMIT ?', binding.agentId, after, limit + 1);
    if (request.op === 'history') {
      // Both participant indexes fetch bounded windows; never sort all retained history.
      rows = rows.concat(this.database.all(
        'SELECT * FROM messages WHERE sender=? AND seq>? ORDER BY seq LIMIT ?', binding.agentId, after, limit + 1));
      rows = [...new Map(rows.map(row => [row.seq, row])).values()].sort((a, b) => Number(a.seq) - Number(b.seq)).slice(0, limit + 1);
    }
    const window = rows.slice(0, limit);
    // ponytail: filter bounded participant windows; pair indexes need a migration if sparse navigation becomes costly.
    const items = window.filter(row => !peer || (row.sender === binding.agentId && row.recipient === peer) ||
      (row.sender === peer && row.recipient === binding.agentId)).map(row => this.message(row));
    const roomItems = request.op === 'inbox' ? this.rooms.pending(binding.agentId, limit) : [];
    return this.project({ ok: true, items, next: rows.length > limit ? Number(window[window.length - 1].seq) : null,
      ...(roomItems.length ? { roomItems } : {}) }, request.fields);
  }
  // Projection is presentation only: it never changes what was accepted or stored.
  private project<T extends { ok: true; items?: unknown[]; next?: unknown }>(result: T, fields?: string[]): T {
    if (!fields?.length || !result.items) return result;
    const items = result.items.map(item => Object.fromEntries(fields
      .filter(field => item && typeof item === 'object' && Object.hasOwn(item, field))
      .map(field => [field, (item as Record<string, unknown>)[field]])));
    // SAFETY: only the item presentation changes; the envelope keys keep their T shape.
    return { ...result, items } as T;
  }
  observe(binding: Binding): number {
    this.guard(binding);
    const rows = this.database.all(OBSERVATION_QUERY, binding.agentId);
    if (rows.length) this.database.transaction(() => {
      this.guard(binding);
      for (const row of rows) this.database.run('UPDATE messages SET observed_at=COALESCE(observed_at,?) WHERE id=?', Date.now(), row.id!);
    });
    const dmRevision = Number(this.database.get(REVISION_QUERY, binding.agentId)!.revision ?? 0);
    return dmRevision + this.rooms.observe(binding.agentId);
  }
  // Launch observation is project-level recovery; it runs only for the current
  // policy generation and never needs a second binding.
  observeLaunches(now = Date.now()): number {
    // Avoid a per-second configuration read when there is nothing to observe.
    const pending = this.database.get(
      "SELECT 1 AS pending FROM launches WHERE state IN ('requested','launching','uncertain') LIMIT 1");
    if (!pending) return 0;
    this.currentPolicy();
    return this.org.observeLaunches(now);
  }
  // Watchdog read/escalation is SQLite-only: no broker, model or manifest reload.
  watchdog(binding: Binding, now: number): Expectation[] {
    BindingSchema.parse(binding);
    requireThat(this.database.get('SELECT id FROM attempts WHERE id=? AND agent=? AND session=? AND ended_at IS NULL',
      binding.attemptId, binding.agentId, binding.sessionId), 'STALE_ATTEMPT', 'Attempt is no longer the live binding.');
    return this.org.watchdog(binding.agentId, now);
  }
  outbox(binding: Binding): Message[] {
    this.guard(binding);
    return this.database.all(OUTBOX_QUERY, binding.agentId)
      .map(row => this.message(row));
  }
  published(binding: Binding, messageIds: string[]): void {
    requireThat(messageIds.length <= 20, 'LIMIT', 'Publication batch exceeds 20.');
    this.database.transaction(() => {
      this.guard(binding);
      for (const id of messageIds) this.database.run(
        'UPDATE messages SET published_at=COALESCE(published_at,?) WHERE id=? AND sender=?', Date.now(), id, binding.agentId);
    });
  }
  close(): void { this.database.close(); }
}
