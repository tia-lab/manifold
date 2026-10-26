import { z } from 'zod';
import { Id } from './policy.ts';

export const BindingSchema = z.strictObject({ agentId: Id, attemptId: Id, sessionId: Id });
export const MessageRowSchema = z.object({
  seq: z.number().int(), id: Id, sender: Id, recipient: Id, conversation: Id,
  correlation: Id.nullable(), body: z.string(), created_at: z.number(),
  published_at: z.number().nullable(), observed_at: z.number().nullable(),
  processed_at: z.number().nullable(),
});
export const ReceiptSchema = z.object({ digest: z.string(), result: z.string() });
// Operator-only recovery of a crashed session's attempt; never a peer or tool operation.
export const ReleaseRequestSchema = z.strictObject({
  agentId: Id,
  reason: z.string().min(1).max(1024).optional(),
});
export const ReleaseRowSchema = z.object({
  agent: Id, attempt: Id, released_by: z.string().min(1).max(64), request_id: Id,
  reason: z.string().nullable(), at: z.number(),
});
export const ReleaseResultSchema = z.strictObject({
  ok: z.literal(true), agent: Id, attempt: Id, requestId: Id, at: z.number(),
  reason: z.string().optional(), replay: z.boolean(),
});
// Operator-only policy-digest rebind; never a peer or tool operation.
export const PolicyRebindRequestSchema = z.strictObject({
  root: z.string().min(1).max(4096),
  reason: z.string().min(1).max(2048),
});
export const PolicyRebindResultSchema = z.strictObject({
  ok: z.literal(true), changed: z.boolean(), projectId: Id,
  fromPolicy: z.string().min(1).max(128), toPolicy: z.string().min(1).max(128),
  fromBlueprint: z.string().max(128), toBlueprint: z.string().max(128),
  requestId: Id, at: z.number(), replay: z.boolean(),
});
export type Binding = z.infer<typeof BindingSchema>;
export type MessageRow = z.infer<typeof MessageRowSchema>;
export type TransportState = 'pending' | 'connected' | 'degraded' | 'stopped';
export type ReleaseRequest = z.infer<typeof ReleaseRequestSchema>;
export type ReleaseResult = z.infer<typeof ReleaseResultSchema>;
export type PolicyRebindRequest = z.infer<typeof PolicyRebindRequestSchema>;
export type PolicyRebindResult = z.infer<typeof PolicyRebindResultSchema>;