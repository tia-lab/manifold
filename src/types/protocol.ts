import { z } from 'zod';
import { Id } from './policy.ts';

export const ErrorCodeSchema = z.enum([
  'INVALID_REQUEST', 'DENIED', 'STALE_POLICY', 'STALE_ATTEMPT', 'CONFLICT',
  'BUSY', 'LIMIT', 'STORAGE_UNAVAILABLE', 'TRANSPORT_DEGRADED', 'INACTIVE',
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;
const sequence = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const page = { after: sequence.default(0), limit: z.number().int().min(1).max(50).default(20) };
export const SendSchema = z.strictObject({
  op: z.literal('send'), requestId: Id, to: Id, conversationId: Id,
  body: z.string().min(1).max(65536).refine(s => Buffer.byteLength(JSON.stringify(s), 'utf8') <= 65536),
  correlationId: Id.optional(),
});
export const AckSchema = z.strictObject({
  op: z.literal('ack'), requestId: Id, messageId: Id,
});
export const RequestSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('status') }),
  z.strictObject({ op: z.literal('peers'), after: Id.optional(), limit: page.limit }),
  z.strictObject({ op: z.literal('inbox'), ...page }),
  z.strictObject({ op: z.literal('history'), ...page }), SendSchema, AckSchema,
]);
export const MutationResultSchema = z.strictObject({
  accepted: z.literal(true), op: z.enum(['send', 'ack']), messageId: Id, sequence,
});
export const MessageSchema = z.strictObject({
  id: Id, sequence, projectId: Id, sender: Id, recipient: Id, conversationId: Id,
  correlationId: Id.nullable(), body: z.string(), kind: z.literal('note'),
  createdAt: z.number(), publishedAt: z.number().nullable(),
  observedAt: z.number().nullable(), processedAt: z.number().nullable(),
});
export const HintSchema = z.strictObject({ messageId: Id, sequence });
export const MessagePageSchema = z.object({ ok: z.literal(true), items: z.array(MessageSchema), next: sequence.nullable() });
export const MutationEnvelopeSchema = z.object({ ok: z.literal(true), result: MutationResultSchema,
  delivery: z.union([
    z.strictObject({ publishedAt: z.number().nullable(), observedAt: z.number().nullable(), processedAt: z.number().nullable() }),
    z.strictObject({ unavailable: z.literal(true) }),
  ]),
});
// Providers require an object root, not a top-level anyOf. Derive its field union
// from Zod variants; Zod still enforces exact per-operation fields and byte limits.
const variants = RequestSchema.options.map(option => z.toJSONSchema(option, { target: 'draft-7', io: 'input' }));
const fields = new Map<string, unknown[]>();
for (const variant of variants) for (const [name, schema] of Object.entries(variant.properties ?? {})) {
  const choices = fields.get(name) ?? [];
  if (!choices.some(choice => JSON.stringify(choice) === JSON.stringify(schema))) choices.push(schema);
  fields.set(name, choices);
}
export const toolParameters = {
  type: 'object', additionalProperties: false, required: ['op'],
  properties: {
    ...Object.fromEntries([...fields].map(([name, choices]) => [name, choices.length === 1 ? choices[0] : { anyOf: choices }])),
    op: { type: 'string', enum: RequestSchema.options.map(option => option.shape.op.value) },
  },
};
export type Request = z.infer<typeof RequestSchema>;
export type Send = z.infer<typeof SendSchema>;
export type Ack = z.infer<typeof AckSchema>;
export type Message = z.infer<typeof MessageSchema>;
export type MutationResult = z.infer<typeof MutationResultSchema>;
export type Hint = z.infer<typeof HintSchema>;
