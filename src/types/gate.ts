import { z } from 'zod';
import { ErrorCodeSchema } from './protocol.ts';
import type { ErrorCode, Request } from './protocol.ts';

// Pillar 5 gate contracts (.dev/phase0-arch.md §1.2). Zod lives here with the types, so a
// stage definition needs no storage, policy, model or Pi import: the shared error-code enum
// is the only runtime import, and it keeps a deny identical to today's refusal.

export const GateVerdictSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('allow') }),
  z.strictObject({ kind: z.literal('deny'), code: ErrorCodeSchema, reason: z.string().min(1).max(2048) }),
  z.strictObject({ kind: z.literal('flag'), gateCode: z.string().min(1).max(64), reason: z.string().min(1).max(2048) }),
]);
/** A stage's decision. Only these three exist: a durable `defer` would need its own store. */
export type GateVerdict = z.infer<typeof GateVerdictSchema>;

/**
 * Band A output, built where today's binding guard runs. It exists only when the attempt is
 * live and the on-disk configuration equals the stored digests, so a dead binding is a
 * refusal at construction rather than a view a stage might reason about.
 */
export const AuthorityViewSchema = z.strictObject({
  attempt: z.string().min(1),
  agent: z.string().min(1),
  /** attempts.policy_generation: the generation this session was bound under. */
  basisGeneration: z.number().int().min(0),
  /** metadata.policy_generation: the generation in force inside the transaction. */
  activeGeneration: z.number().int().min(0),
  /** Pillar 2 fence set. Empty until the fence table lands; nothing reads it yet. */
  fenced: z.array(z.strictObject({
    generation: z.number().int().min(0), scope: z.string(), reason: z.string(),
  })),
  /** The stored digests, asserted equal to the on-disk configuration when this view was built. */
  configDigests: z.strictObject({ policy: z.string(), blueprint: z.string(), limits: z.string() }),
});
export type AuthorityView = z.infer<typeof AuthorityViewSchema>;

/** Pillar 2 member_grants row view. Declared here so the context shape is final; unused in 5a. */
export const GrantViewSchema = z.strictObject({
  agent: z.string().min(1),
  capability: z.string().min(1).max(64),
  scope: z.string().min(1).max(64),
  expiresAt: z.number().int().min(0).optional(),
});
export type GrantView = z.infer<typeof GrantViewSchema>;

/**
 * A model-derived judgment computed OUTSIDE the mutation transaction and applied inside it
 * (§1.3, §1.12). It is never a request field: the only way in is the trusted in-process
 * `external` parameter of `Store.execute`.
 */
export const ExternalVerdictSchema = z.strictObject({
  stage: z.string().min(1).max(64),
  subjectDigest: z.string().min(1).max(128),
  verdict: z.enum(['allow', 'deny', 'flag']),
  code: z.string().min(1).max(64).optional(),
  reason: z.string().min(1).max(2048).optional(),
  rubricDigest: z.string().min(1).max(128).optional(),
  numericScore: z.number().optional(),
  /** metadata.policy_generation this verdict was computed against; re-checked before use. */
  basisGeneration: z.number().int().min(0),
  /** The configuration digests it was computed against; re-checked before use. */
  configDigests: z.strictObject({ policy: z.string(), blueprint: z.string(), limits: z.string() }),
  computedAt: z.number().int().min(0),
  /** A stale judgment is "unavailable", never "allow". */
  expiresAt: z.number().int().min(0),
});
export type ExternalVerdict = z.infer<typeof ExternalVerdictSchema>;

/** Everything a stage may read. Nothing here writes, and nothing here is a Promise. */
export interface GateContext {
  readonly actor: string;
  readonly op: Request['op'];
  readonly requestId: string;
  /** The transaction's clock; one instant for every stage in the run. */
  readonly now: number;
  readonly authority: AuthorityView;
  /** Capacity is read lazily, so a replayed request never pays for a count it will not use. */
  readonly budget?: {
    readonly peerPending: number;
    readonly controlPending: number;
    readonly roomPending: number;
  };
  /** 4a input. Trusted in-process only; a peer or model can never submit its own verdict. */
  readonly external?: Readonly<Record<string, ExternalVerdict>>;
  readonly grants?: ReadonlyArray<GrantView>;
}

/**
 * One gate stage. `check` returns a verdict, never a Promise: a write lock held across a
 * model or network call would stall every other session in the project (F4).
 */
export interface GateStage {
  readonly id: 'identity.binding' | 'permission' | 'budget' | 'quality.alignment' | (string & {});
  readonly phase: 10 | 20 | 30 | 40;
  /** `open-recorded` never means silent: it always leaves a row. */
  readonly fail: 'closed' | 'open-recorded';
  /**
   * Reserved for Pillar 1 priority sends. `gate_decisions` stores deny/flag only, so the
   * Phase-1 registry refuses a stage that sets this instead of silently writing nothing.
   */
  readonly recordAllow?: boolean;
  check(input: { readonly actor: string; readonly request: Request; readonly context: GateContext }): GateVerdict;
}

/** One recorded decision. Only deny and flag exist; the allow path stays write-free. */
export const GateRecordSchema = z.strictObject({
  actor: z.string().min(1),
  stage: z.string().min(1).max(64),
  verdict: z.enum(['deny', 'flag']),
  code: z.string().min(1).max(64),
  reason: z.string().min(1).max(2048),
  op: z.string().min(1).max(64),
  requestId: z.string().max(256),
  subjectDigest: z.string().min(1).max(128),
  at: z.number().int().min(0),
});
export type GateRecord = z.infer<typeof GateRecordSchema>;

/** What one run needs from the front door. SQL, receipts and the effect stay with the caller. */
export interface GateRun<R> {
  /** Stages after identity, in the order the front door wants them within a phase. */
  readonly stages: readonly GateStage[];
  /** Phase 10, invoked where today's binding guard runs. Always fail-closed. */
  readonly identity: GateStage;
  readonly actor: string;
  readonly request: Request;
  /** Called once, inside the mutation transaction. */
  context(): GateContext;
  /** Legacy guard closures (the permission checks that read durable state). */
  permissionHook?: () => void;
  /**
   * The front door's own branch between phases 10 and 20. `ack` delegates to room
   * deliveries here; returning a result short-circuits the run, exactly as today's early
   * `return` does, without making a room write look like a gate stage.
   */
  branch?: () => R | undefined;
  /** The receipt probe: invoked after phases 10 and 20, before capacity is spent. */
  replay: () => R | undefined;
  /** In-transaction recorder for flag rows. `gate.ts` owns no SQL. */
  record: (decision: GateRecord) => void;
}

export type GateOutcome<R> =
  | { readonly kind: 'replay'; readonly result: R }
  | { readonly kind: 'allowed'; readonly flags: readonly GateRecord[] }
  | {
    readonly kind: 'denied';
    readonly code: ErrorCode;
    readonly reason: string;
    readonly failures: readonly GateRecord[];
  };
