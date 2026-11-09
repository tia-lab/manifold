import { randomUUID } from 'node:crypto';
import { Database } from './database.ts';
import { ATTEMPT_AUTHORITY_QUERY, GATE_DECISION_INSERT, INBOX_QUERY, MESSAGES_PRIORITY_COLUMN,
  OUTBOX_QUERY, OBSERVATION_QUERY, POLICY_REVISION_EXISTS, PRIORITY_AUDIT_INSERT, PRIORITY_PENDING,
  PRIORITY_SCHEMA, REVISION_QUERY } from './schema.ts';
import { ensureColumn } from './org/schema.ts';
import { CONTROL_SENDER, canSend, digest, findAgent, permitSend, projectRoot } from '../policy.ts';
import { loadActiveConfiguration } from '../loader/index.ts';
import { ensureOrgSchema, OrgStorage, prepareOrgSchema } from './org/index.ts';
import type { TeamsBlueprint, Expectation, Launcher, PaneProvider, SessionTerminator } from '../types/org.ts';
import type { Limits } from '../types/limits.ts';
import { ManifoldError, requireThat, safeError } from '../errors.ts';
import { BindingSchema, MessageRowSchema, ReceiptSchema, ReleaseRequestSchema, ReleaseResultSchema } from '../types/storage.ts';
import { seatAgents } from './seats.ts';
import { processIsAlive, processStartMs } from '../process.ts';
import { RELEASES_SCHEMA } from './releases.ts';
import { RoomService } from './rooms.ts';
import { pruneMessages } from './retention.ts';
import type { Binding, ReleaseResult } from '../types/storage.ts';
import { MessageSchema, MutationResultSchema, RequestSchema } from '../types/protocol.ts';
import { helpFor } from '../types/help.ts';
import { GateRunner, applyExternal, gateDecision, gateTransaction } from './gate.ts';
import { fenceVerdict, requireUnfenced } from './org/core.ts';
import type { AuthorityView, ExternalVerdict, GateContext, GateRecord, GateRun, GateStage } from '../types/gate.ts';
import { doctorReport } from '../doctor.ts';
import type { Ack, Message, MutationResult, OrgMutationResult, Request, Send } from '../types/protocol.ts';

// Assignment/rework notices are system control traffic: the reserved control sender is a
// non-agent identity, so peer sends cannot forge it. Control mail is exempt from peer
// routing and uses its own bounded budget instead of the 64-message peer budget.
const PEER_CAPACITY = 64;
const CONTROL_CAPACITY = 64;
// Pillar 1 (3.3, D-P0-20): the priority ration is a code constant in this slice, counted per
// recipient, and separate from both 64-message budgets above.
const PRIORITY_CAPACITY = 8;
interface AttemptAuthorityRow {
  attempt_generation?: number; policy?: string; blueprint?: string; limits?: string; active_generation?: number;
  fence_generation?: number | null; fence_scope?: string | null; fence_reason?: string | null;
}
// A priority row spends the priority ration only, so it is not counted against peer capacity
// (3.3(3)); with no priority rows present this is exactly the query it has always been.
const PEER_PENDING = 'SELECT COUNT(*) AS n FROM messages WHERE processed_at IS NULL AND sender<>? AND priority=0';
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
  // The single gate runner; `send`/`ack` are its only front doors in this slice.
  readonly gate = new GateRunner();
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
    // Pillar 1 (3.3): the flag column is additive, so an existing database gains it here,
    // before the ration index and the append-only audit table that name it.
    ensureColumn(this.database.db, 'messages', 'priority', MESSAGES_PRIORITY_COLUMN);
    this.database.db.exec(PRIORITY_SCHEMA);
    // Steady state is one read; a write happens only when the table is over the cap.
    this.pruneStoredMessages();
    this.rooms.prune();
    const serverKey = this.policy.connection.serversEnv;
    const serverValue = options?.servers ?? process.env[serverKey];
    const launchEnv = options?.launchEnv ?? (serverValue ? { [serverKey]: serverValue } : undefined);
    this.org = new OrgStorage(this.database, this.root, this.policy, this.teamsBlueprint, this.teamsBlueprintHash,
      this.limits,
      options?.launcher, options?.paneProvider, options?.terminator, launchEnv,
      (actor, assignee, assignment, now, rationale) => this.notifyAssignment(actor, assignee, assignment, now, rationale),
      (actor, recipient, subject, body) => this.notifyControl(actor, recipient, subject, body));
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
  // Pillar 5 band A plus the Pillar 2 fence set: one statement reads the live attempt, the
  // active metadata and this agent's fence rows, and the on-disk configuration must always
  // match storage (that digest check is NOT a fence; the in-memory policy may intentionally be
  // one generation old). Built where today's guard runs, outside every mutation transaction.
  private authorityView(binding: Binding): AuthorityView {
    BindingSchema.parse(binding);
    findAgent(this.policy, binding.agentId);
    const current = loadActiveConfiguration(this.root);
    const rows = this.database.all(ATTEMPT_AUTHORITY_QUERY,
      binding.attemptId, binding.agentId, binding.sessionId) as AttemptAuthorityRow[];
    const row = rows[0];
    requireThat(row, 'STALE_ATTEMPT', 'Attempt is no longer the live binding.');
    requireThat(current.policyDigest === String(row.policy ?? '') &&
      current.blueprintDigest === String(row.blueprint ?? '') &&
      current.limitsDigest === String(row.limits ?? ''),
      'STALE_POLICY', 'Configuration changed; stop and reconcile before reload.');
    const basisGeneration = Number(row.attempt_generation ?? 0);
    const activeGeneration = Number(row.active_generation ?? 0);
    return {
      attempt: binding.attemptId, agent: binding.agentId, basisGeneration, activeGeneration,
      fenced: this.fences(rows, basisGeneration, activeGeneration),
      configDigests: {
        policy: String(row.policy ?? ''), blueprint: String(row.blueprint ?? ''), limits: String(row.limits ?? ''),
      },
    };
  }
  // The durable fence set: a transition AFTER this session's basis that named this agent (§2.2).
  // A database whose active generation has no recorded revision was advanced by a runtime that
  // classified nothing, so it is treated as R0 — over-fence, never under-fence.
  private fences(rows: readonly AttemptAuthorityRow[], basisGeneration: number,
    activeGeneration: number): AuthorityView['fenced'] {
    const fenced = rows.filter(row => row.fence_generation !== null && row.fence_generation !== undefined)
      .map(row => ({ generation: Number(row.fence_generation), scope: String(row.fence_scope ?? ''),
        reason: String(row.fence_reason ?? '') }));
    if (fenced.length || basisGeneration >= activeGeneration) return fenced;
    if (this.database.get(POLICY_REVISION_EXISTS, activeGeneration)) return fenced;
    return [{ generation: activeGeneration, scope: 'all',
      reason: 'No policy revision was recorded for generation ' + activeGeneration +
        '; every live attempt is fenced.' }];
  }
  // One query checks the live attempt and the active metadata. Configuration files must
  // always match storage; the in-memory policy may intentionally be one generation old.
  private guardState(binding: Binding): { attemptGeneration: number; activeGeneration: number } {
    const view = this.authorityView(binding);
    return { attemptGeneration: view.basisGeneration, activeGeneration: view.activeGeneration };
  }
  // Guard the live binding and current configuration without requiring the in-memory
  // policy to equal the active one. Old-generation sessions keep messaging and reads.
  private guard(binding: Binding): number { return this.guardState(binding).attemptGeneration; }
  // Authority is the only thing a rebind revokes from a live session, and only when the
  // transition fenced it. Same code (STALE_POLICY) as before; the message now names the fences.
  private authorityGuard(binding: Binding): void {
    requireUnfenced(this.authorityView(binding));
  }
  // ---------------------------------------------------------------------------------------
  // Pillar 5 gate seam. `send`/`ack` are the only front doors wired here; the runner, the
  // recorded decisions and the external-verdict re-check are shared with every later door.
  // ---------------------------------------------------------------------------------------
  // Phase 10: the identity stage adds the generation fence to band A's facts.
  private identityStage(): GateStage {
    return { id: 'identity.binding', phase: 10, fail: 'closed',
      check: ({ request, context }) => fenceVerdict(request.op, context.authority) };
  }
  // Phase 20: the directed-route check is pure policy; the ACK exact-recipient check reads
  // the message row, so it runs as the phase-20 permission hook of the same stage.
  private permissionStage(): GateStage {
    return { id: 'permission', phase: 20, fail: 'closed',
      check: ({ actor, request }) => {
        if (request.op !== 'send') return { kind: 'allow' };
        permitSend(this.policy, actor, request.to);
        // Pillar 1 (3.3(2), 3.3(4)): interrupting is an explicit capability - blueprint field
        // OR member grant, read through the EFFECTIVE permission - and it always carries a
        // reason. Both refusals happen here, inside the send transaction, before any insert.
        if (request.priority !== true) return { kind: 'allow' };
        requireThat(typeof request.reason === 'string' && request.reason.trim().length > 0, 'INVALID_REQUEST',
          'A priority send requires a reason: state why this recipient must stop and read now.');
        requireThat(this.org.effectivePermissionOf(actor).canInterrupt, 'DENIED',
          'Role(s) without canInterrupt may not send priority mail; the owner can grant it with member.grant.');
        return { kind: 'allow' };
      } };
  }
  // Phase 30: rationing is cheap and numeric, and must work with no model reachable.
  private budgetStage(op: 'send' | 'ack'): GateStage {
    return { id: 'budget', phase: 30, fail: 'closed',
      check: ({ context, request }) => {
        if (op !== 'send') return { kind: 'allow' };
        // Pillar 1 (3.3(3)): a priority send is rationed per recipient from its own small
        // budget; it never spends, and is never spent by, the 64-message peer budget.
        if (request.op === 'send' && request.priority === true) {
          const priorityPending = Number((this.database.get(PRIORITY_PENDING, request.to) as { n: number }).n);
          requireThat(priorityPending < PRIORITY_CAPACITY, 'LIMIT',
            'Priority ration reached for this recipient (' + PRIORITY_CAPACITY +
            ' unread); they can still ACK to drain it.');
          return { kind: 'allow' };
        }
        const pending = context.budget ? context.budget.peerPending : 0;
        requireThat(pending < PEER_CAPACITY, 'LIMIT', 'Peer inbox capacity reached; recipients can still ACK to drain it.');
        return { kind: 'allow' };
      } };
  }
  // Phase 40: the Jev slot. No goal or rubric configured means no verdict supplied, so the
  // pass-through allows; a supplied verdict is honoured only after the §1.3 re-checks.
  private qualityStage(): GateStage {
    return { id: 'quality.alignment', phase: 40, fail: 'open-recorded',
      check: ({ actor, request, context }) => applyExternal(context.external?.['quality.alignment'], context,
        { stage: 'quality.alignment', subjectDigest: digest({ op: request.op, actor, request }), fail: 'open-recorded' }) };
  }
  private gateStages(op: 'send' | 'ack'): readonly GateStage[] {
    return [this.permissionStage(), this.budgetStage(op), this.qualityStage()];
  }
  private gateContext(binding: Binding, request: Send | Ack,
    external?: Readonly<Record<string, ExternalVerdict>>): GateContext {
    const count = (sql: string) => Number((this.database.get(sql, CONTROL_SENDER) as { n: number }).n);
    return {
      actor: binding.agentId, op: request.op, requestId: request.requestId, now: Date.now(),
      authority: this.authorityView(binding),
      // Capacity is read per field, so a replayed request never pays for a count it does not
      // use and the send path performs exactly the one count it performs today.
      budget: {
        get peerPending() { return count(PEER_PENDING); },
        get controlPending() { return count(CONTROL_PENDING); },
        // Room capacity is enforced inside the rooms front door (Pillar 5 slice 5b).
        get roomPending() { return 0; },
      },
      ...(external ? { external } : {}),
    };
  }
  private recordGate(decision: GateRecord): void {
    this.database.run(GATE_DECISION_INSERT, decision.actor, decision.stage, decision.verdict, decision.code,
      decision.reason, decision.op, decision.requestId, decision.subjectDigest, decision.at);
  }
  // Run one front door's stages and effect in a single transaction; on denial the whole
  // mutation rolls back, then the decision is recorded, then the original refusal is thrown.
  private gated<R>(run: GateRun<R>, effect: () => R): R {
    return gateTransaction(this.gate, this.database, run, effect);
  }
  // Pillar 5 band A for org/room mutations: identity resolves HERE, outside the mutation
  // transaction, exactly where today's guard ran (authorityGuard/guard). A denial is recorded
  // on its own, then thrown, so no mutation transaction is ever opened for a dead binding.
  private admit(binding: Binding, request: Request): AuthorityView {
    let authority: AuthorityView;
    try {
      authority = this.authorityView(binding);
    } catch (error) {
      const safe = safeError(error);
      this.recordOutside('identity.binding', binding.agentId, request, safe.code, safe.message);
      throw new ManifoldError(safe.code, safe.message);
    }
    const verdict = fenceVerdict(request.op, authority);
    if (verdict.kind === 'deny') {
      this.recordOutside('identity.binding', binding.agentId, request, verdict.code, verdict.reason);
      throw new ManifoldError(verdict.code, verdict.reason);
    }
    return authority;
  }
  // No transaction is open here: the row is written on its own, and losing it still refuses.
  private recordOutside(stage: string, actor: string, request: Request, code: string, reason: string): void {
    try {
      this.recordGate(gateDecision({ actor, stage, verdict: 'deny', code, reason, op: request.op,
        requestId: 'requestId' in request ? String(request.requestId) : '',
        subjectDigest: digest({ op: request.op, actor, request }) }));
    } catch { /* retain the denial */ }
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
  private send(binding: Binding, request: Send, external?: Readonly<Record<string, ExternalVerdict>>): MutationResult {
    // Same checks in the same order as the inline body: identity, route, receipt, capacity.
    return this.gated<MutationResult>({
      stages: this.gateStages('send'), identity: this.identityStage(), actor: binding.agentId, request,
      context: () => this.gateContext(binding, request, external),
      replay: () => this.replay(binding.agentId, request),
      record: decision => this.recordGate(decision),
    }, () => {
      const id = randomUUID(), at = Date.now();
      // 3.3(1): the flag rides the normal immutable row, so ordering stays exactly seq.
      const priority = request.priority === true;
      const inserted = this.database.run(
        'INSERT INTO messages(id,sender,recipient,conversation,correlation,body,created_at,priority) VALUES(?,?,?,?,?,?,?,?)',
        id, binding.agentId, request.to, request.conversationId, request.correlationId ?? null, request.body, at,
        priority ? 1 : 0);
      // 3.3(4): one append-only audit row per ACCEPTED priority send, with its reason, in the
      // same transaction as the message and its receipt. Unflagged sends write no such row.
      if (priority)
        this.database.run(PRIORITY_AUDIT_INSERT, binding.agentId, request.to, id, String(request.reason), at);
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
  // Permission grants are durable state, so the grantee must be woken by control mail that
  // spends the same bounded control budget as every other control notice.
  private notifyControl(actor: string, recipient: string, subject: string, body: string): void {
    const pending = Number(this.database.get(CONTROL_PENDING, CONTROL_SENDER)!.n);
    requireThat(pending < CONTROL_CAPACITY, 'LIMIT', 'Control notification capacity reached; recipients can still ACK to drain it.');
    this.database.run(
      'INSERT INTO messages(id,sender,recipient,conversation,correlation,body,created_at) VALUES(?,?,?,?,?,?,?)',
      randomUUID(), CONTROL_SENDER, recipient, 'control-' + subject, null,
      body + ' (' + actor + ').', Date.now());
  }
  private ack(binding: Binding, request: Ack, external?: Readonly<Record<string, ExternalVerdict>>): MutationResult {
    let target: { seq?: number; recipient?: string } | undefined;
    return this.gated<MutationResult>({
      stages: this.gateStages('ack'), identity: this.identityStage(), actor: binding.agentId, request,
      context: () => this.gateContext(binding, request, external),
      // A room delivery is acknowledged by the rooms front door, exactly between identity
      // and the direct-message permission check, as today.
      branch: () => this.rooms.ack(binding.agentId, request),
      // The exact-recipient check reads the message row once; the effect reuses that row.
      permissionHook: () => {
        target = this.database.get('SELECT seq,recipient FROM messages WHERE id=?', request.messageId) as
          { seq?: number; recipient?: string } | undefined;
        requireThat(target?.recipient === binding.agentId, 'DENIED', 'Only the exact message recipient can acknowledge.');
      },
      replay: () => this.replay(binding.agentId, request),
      record: decision => this.recordGate(decision),
    }, () => {
      requireThat(target, 'STORAGE_UNAVAILABLE', 'Acknowledge target disappeared inside its transaction.');
      this.database.run('UPDATE messages SET processed_at=COALESCE(processed_at,?) WHERE id=?', Date.now(), request.messageId);
      return this.record(binding.agentId, request, { accepted: true, op: 'ack', messageId: request.messageId, sequence: Number(target.seq) });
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
  // `external` is the trusted in-process 4a input (Pillar 5 §1.3). It is a parameter, never a
  // request field, so a peer or model can never submit its own judgment.
  execute(binding: Binding, input: unknown, options?: { external?: Readonly<Record<string, ExternalVerdict>> }) {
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
      // Identity (band A) resolves outside the room transaction, as today's guard did.
      const authority = this.admit(binding, request);
      return { ok: true, result: this.rooms.post(binding.agentId, request, authority) };
    }
    if (request.op === 'room.read' || request.op === 'room.digest') {
      this.guard(binding);
      // Pillar 3 (3c): a digest is a read too — off the gate, same access check, no cursor move.
      if (request.op === 'room.digest') return this.rooms.digest(binding.agentId, request);
      const read = this.rooms.read(binding.agentId, request);
      // Pillar 3 (3b): reuse the ONE projection rule; no fields means the untouched read.
      return 'fields' in request && request.fields ? this.project(read, request.fields) : read;
    }
    if (request.op === 'send' || request.op === 'ack') {
      const result = request.op === 'send'
        ? this.send(binding, request, options?.external)
        : this.ack(binding, request, options?.external);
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
      // Identity (band A) resolves OUTSIDE the mutation transaction, at today's placement:
      // OrgStorage.execute asserts the configuration, then mutate() opens its own transaction.
      const authority = this.admit(binding, request);
      const result = this.org.execute(binding.agentId, request, authority);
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
      // Pillar 1 (§3.3): priority mail lists first and stays stable on `seq` inside each group.
      // Per-recipient pending is already bounded (peer + priority + control rations), so the sort
      // is trivial; the `priority` key appears only on a priority row, which keeps an inbox with
      // no priority mail byte-identical to today.
      const pendingMessages = this.database.all(
        'SELECT id, sender, conversation, created_at, priority FROM messages INDEXED BY inbox_pending' +
        ' WHERE recipient=? AND processed_at IS NULL ORDER BY priority DESC, seq LIMIT 5', binding.agentId)
        .map(row => ({ id: row.id, sender: row.sender, conversationId: row.conversation,
          kind: 'note', createdAt: row.created_at, ...(Number(row.priority) === 1 ? { priority: true } : {}) }));
      const pendingRooms = this.rooms.pending(binding.agentId, 5);
      // Pillar 3 (3a): per-room unread cursors, so an agent skips rooms with nothing new. Only
      // rooms with unread mail appear, so a caught-up view is exactly today's shape.
      const roomUnread = this.rooms.unreadByRoom(binding.agentId);
      return { ok: true, whoami: identity, assignments: page.items, next: page.next,
        pending: pending + this.rooms.pendingCount(binding.agentId), pendingMessages, pendingRooms,
        ...(roomUnread.length ? { roomUnread } : {}) };
    }
    if (request.op === 'status') {
      // Pillar 1 (§3.3): the receiver marker is one bounded count on the priority partial index,
      // reported only when non-zero so a project with no priority mail keeps today's bytes.
      const priorityPending = Number(this.database.get(PRIORITY_PENDING, binding.agentId)!.n);
      return { ok: true, projectId: this.policy.projectId, binding,
        pending: Number(this.database.get('SELECT COUNT(*) AS n FROM messages INDEXED BY inbox_pending WHERE recipient=? AND processed_at IS NULL', binding.agentId)!.n)
          + this.rooms.pendingCount(binding.agentId),
        ...(priorityPending ? { priorityPending } : {}) };
    }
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
