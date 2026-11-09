import { ManifoldError, requireThat, safeError } from '../errors.ts';
import { digest } from '../policy.ts';
import { Database } from './database.ts';
import { ExternalVerdictSchema } from '../types/gate.ts';
import { ErrorCodeSchema } from '../types/protocol.ts';
import type { AuthorityView, ExternalVerdict, GateContext, GateOutcome, GateRecord, GateRun, GateStage, GateVerdict } from '../types/gate.ts';
import type { ErrorCode, Request } from '../types/protocol.ts';

// The single gate runner (.dev/phase0-arch.md §1.4): stages run in phase order inside the
// caller's transaction. This module owns no SQL — the front door injects `record`, `replay`
// and the effect — and it never awaits, so it can never hold the write lock across I/O.

/**
 * Operations whose authority a rebind revokes from a live old-generation session. Messaging,
 * reads and room posts are not on this list: an old generation keeps them (F5).
 */
export const AUTHORITY_OPS: ReadonlySet<string> = new Set([
  'team.compose', 'team.scale', 'team.drain', 'team.retire', 'team.archive',
  'team.launch', 'team.reconcile', 'team.room',
  'room.grant', 'room.revoke',
  'task.create', 'task.deps', 'feature.plan', 'dispatch',
  'assign', 'report', 'finalize', 'complete', 'fail', 'assignment.close',
  // Pillar 2 (§2.5): granting or revoking a permission changes authority itself, so a fenced
  // session can never use it to widen its own authority.
  'member.grant', 'member.revoke',
]);

/** One message for every generation refusal, so the guard and the stage cannot drift. */
export function generationMessage(view: AuthorityView): string {
  return 'This session is pinned to policy generation ' + view.basisGeneration + ' but generation ' +
    view.activeGeneration + ' is active; restart the session to receive its authority.';
}

/**
 * The identity stage's decision over band A's facts. A dead binding or a moved configuration
 * is refused while the view is built (those are queries, not verdicts); what remains is the
 * generation fence, which only authority moves trip.
 */
export function identityVerdict(op: string, view: AuthorityView): GateVerdict {
  if (!AUTHORITY_OPS.has(op)) return { kind: 'allow' };
  return view.basisGeneration === view.activeGeneration
    ? { kind: 'allow' }
    : { kind: 'deny', code: 'STALE_POLICY', reason: generationMessage(view) };
}

/** The one builder for a recorded decision, shared by every front door and the runner. */
export function gateDecision(input: {
  actor: string; op: string; requestId: string; stage: string; verdict: 'deny' | 'flag';
  code: string; reason: string; subjectDigest: string;
}): GateRecord {
  return { ...input, reason: input.reason.slice(0, 2048), at: Date.now() };
}

/**
 * The one landing for a front door's mutation (`§1.4`): the runner and the effect share a
 * single transaction, and a denial rolls it back, records ONE decision in its own statement,
 * then rethrows the original refusal. Losing the audit row never converts a deny into an allow.
 * Front doors that keep two transactions (the retire/release splits) call this inside each.
 */
export function gateTransaction<R>(runner: GateRunner, database: Database, run: GateRun<R>,
  effect: () => R): R {
  try {
    return database.transaction(() => {
      const outcome = runner.run(run);
      if (outcome.kind === 'denied') throw new GateDenial(outcome.code, outcome.reason, outcome.failures);
      if (outcome.kind === 'replay') return outcome.result;
      return effect();
    });
  } catch (error) {
    if (error instanceof GateDenial) {
      const decision = error.failures[0];
      if (decision) { try { run.record(decision); } catch { /* retain the denial */ } }
      throw new ManifoldError(error.code, error.message);
    }
    throw error;
  }
}

/** Codes a pass-through stage records when its pre-computed verdicts cannot be honoured. */
export const GATE_VERDICT_UNAVAILABLE = 'GATE_VERDICT_UNAVAILABLE';
export const GATE_VERDICT_STALE = 'GATE_VERDICT_STALE';
export const GATE_STAGE_UNAVAILABLE = 'GATE_STAGE_UNAVAILABLE';

/**
 * A denial travelling through the caller's transaction so its effect rolls back. It extends
 * ManifoldError so `safeError` and `Database.transaction` pass it through untouched; the
 * front door recognises it outside the rollback to write the audit row on its own.
 */
export class GateDenial extends ManifoldError {
  readonly failures: readonly GateRecord[];
  constructor(code: ErrorCode, reason: string, failures: readonly GateRecord[]) {
    super(code, reason);
    this.name = 'GateDenial';
    this.failures = failures;
  }
}

/**
 * Apply a pre-computed external verdict (§1.3, §1.12). Every rejection is downgraded to the
 * stage's fail policy and carries the code that is recorded, so an unusable judgment is
 * never silently treated as an allow.
 */
export function applyExternal(
  input: ExternalVerdict | undefined,
  context: GateContext,
  expected: { stage: string; subjectDigest: string; fail: 'closed' | 'open-recorded' },
): GateVerdict {
  // No verdict supplied: no goal or rubric is configured, so nothing is gated (§1.9).
  if (input === undefined) return { kind: 'allow' };
  const parsed = ExternalVerdictSchema.safeParse(input);
  if (!parsed.success)
    return downgrade(expected.fail, GATE_VERDICT_UNAVAILABLE, 'External verdict for ' + expected.stage + ' is malformed.');
  const verdict = parsed.data;
  // 1. It must be a verdict for THIS stage: one computed for another stage can never apply.
  if (verdict.stage !== expected.stage)
    return downgrade(expected.fail, GATE_VERDICT_UNAVAILABLE,
      'External verdict was computed for stage ' + verdict.stage + ', not ' + expected.stage + '.');
  // 2. It must be about THIS body and op, so a judgment can never move to another request.
  if (verdict.subjectDigest !== expected.subjectDigest)
    return downgrade(expected.fail, GATE_VERDICT_UNAVAILABLE, 'External verdict was computed for a different subject.');
  // 3. Expiry is the coarse guard: too old to trust is unavailable, not allow.
  if (!(verdict.expiresAt > context.now))
    return downgrade(expected.fail, GATE_VERDICT_UNAVAILABLE, 'External verdict for ' + expected.stage + ' expired before it was applied.');
  // 4. The generation re-check (§1.12): a verdict computed against state that has since moved
  // is downgraded, never carried by its old decision.
  const authority = context.authority;
  if (verdict.basisGeneration !== authority.activeGeneration ||
      verdict.configDigests.policy !== authority.configDigests.policy ||
      verdict.configDigests.blueprint !== authority.configDigests.blueprint ||
      verdict.configDigests.limits !== authority.configDigests.limits)
    return downgrade(expected.fail, GATE_VERDICT_STALE,
      'External verdict for ' + expected.stage + ' was computed against policy generation ' + verdict.basisGeneration +
      '; generation ' + authority.activeGeneration + ' is in force.');
  if (verdict.verdict === 'allow') return { kind: 'allow' };
  if (verdict.verdict === 'flag')
    return { kind: 'flag', gateCode: verdict.code ?? 'GATE_VERDICT_FLAG',
      reason: verdict.reason ?? 'External verdict flagged this request.' };
  const code = ErrorCodeSchema.safeParse(verdict.code);
  return { kind: 'deny', code: code.success ? code.data : 'DENIED',
    reason: verdict.reason ?? 'External verdict denied this request.' };
}

function downgrade(fail: 'closed' | 'open-recorded', gateCode: string, reason: string): GateVerdict {
  if (fail === 'open-recorded') return { kind: 'flag', gateCode, reason };
  // A closed stage cannot proceed on an unusable judgment: map to the nearest existing code.
  return { kind: 'deny', code: gateCode === GATE_VERDICT_STALE ? 'STALE_POLICY' : 'DENIED', reason };
}

function requestIdOf(request: Request): string {
  return 'requestId' in request ? String(request.requestId) : '';
}

function record<R>(run: GateRun<R>, stage: string, verdict: 'deny' | 'flag', code: string, reason: string,
  subjectDigest: string): GateRecord {
  return gateDecision({
    actor: run.actor, stage, verdict, code, reason, op: run.request.op,
    requestId: requestIdOf(run.request), subjectDigest,
  });
}

export class GateRunner {
  /**
   * Run one front door's stages. Identity (phase 10), the front door's own branch, permission
   * (20), the receipt probe, capacity (30), quality (40); the caller then performs the effect
   * and its receipt. A denial short-circuits, so a later stage leaves no trace.
   */
  run<R>(run: GateRun<R>): GateOutcome<R> {
    const stages = this.registry(run);
    const subjectDigest = digest({ op: run.request.op, actor: run.actor, request: run.request });
    let context: GateContext;
    try {
      context = run.context();
    } catch (error) {
      // Band A is the identity stage's data: a dead binding or a moved configuration is an
      // identity denial, with the code today's guard already throws.
      const safe = safeError(error);
      return { kind: 'denied', code: safe.code, reason: safe.message,
        failures: [record(run, run.identity.id, 'deny', safe.code, safe.message, subjectDigest)] };
    }
    const deny = (stage: string, code: ErrorCode, reason: string): GateOutcome<R> =>
      ({ kind: 'denied', code, reason, failures: [record(run, stage, 'deny', code, reason, subjectDigest)] });
    const flags: GateRecord[] = [];
    const phase = (value: 10 | 20 | 30 | 40): GateOutcome<R> | undefined => {
      if (value === 20 && run.permissionHook) {
        try {
          run.permissionHook();
        } catch (error) {
          const safe = safeError(error);
          return deny(stages.find(stage => stage.phase === 20)?.id ?? 'permission', safe.code, safe.message);
        }
      }
      for (const stage of stages) {
        if (stage.phase !== value) continue;
        let verdict: GateVerdict;
        try {
          verdict = stage.check({ actor: run.actor, request: run.request, context });
        } catch (error) {
          // A throwing stage is converted by policy, never propagated raw (§1.8).
          const safe = safeError(error);
          verdict = stage.fail === 'closed'
            ? { kind: 'deny', code: safe.code, reason: safe.message }
            : { kind: 'flag', gateCode: GATE_STAGE_UNAVAILABLE, reason: safe.message };
        }
        if (verdict.kind === 'deny') return deny(stage.id, verdict.code, verdict.reason);
        if (verdict.kind === 'flag') {
          const flag = record(run, stage.id, 'flag', verdict.gateCode, verdict.reason, subjectDigest);
          flags.push(flag);
          run.record(flag);
        }
      }
      return undefined;
    };
    const identity = phase(10); if (identity) return identity;
    const branch = run.branch?.(); if (branch !== undefined) return { kind: 'replay', result: branch };
    const permission = phase(20); if (permission) return permission;
    // Retry safety: the probe sits between permission and capacity, exactly where the
    // recorded result already returns without spending or losing capacity.
    const replay = run.replay(); if (replay !== undefined) return { kind: 'replay', result: replay };
    const budget = phase(30); if (budget) return budget;
    const quality = phase(40); if (quality) return quality;
    return { kind: 'allowed', flags };
  }
  /**
   * A fixed registry assembled by the caller: no plugin loading, no configuration that adds
   * a stage, no path for a peer message to register one.
   */
  private registry<R>(run: GateRun<R>): readonly GateStage[] {
    requireThat(run.identity.phase === 10, 'INVALID_REQUEST', 'The identity stage must run at phase 10.');
    requireThat(run.identity.fail === 'closed', 'INVALID_REQUEST', 'The identity stage must fail closed.');
    const stages = [run.identity, ...run.stages];
    requireThat(new Set(stages.map(stage => stage.id)).size === stages.length, 'INVALID_REQUEST',
      'Gate stage ids must be unique.');
    requireThat(stages.filter(stage => stage.phase === 10).length === 1, 'INVALID_REQUEST',
      'Only identity.binding may run at phase 10.');
    requireThat(!stages.some(stage => stage.recordAllow), 'INVALID_REQUEST',
      'Phase 1 cannot record allow verdicts: gate_decisions stores deny and flag only.');
    // Stable sort: registration order is preserved inside a phase.
    return [...stages].sort((left, right) => left.phase - right.phase);
  }
}

