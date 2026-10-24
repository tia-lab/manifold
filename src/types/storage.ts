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
export type Binding = z.infer<typeof BindingSchema>;
export type MessageRow = z.infer<typeof MessageRowSchema>;
export type TransportState = 'pending' | 'connected' | 'degraded' | 'stopped';
