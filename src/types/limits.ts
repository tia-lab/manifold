import { z } from 'zod';

// Project-level concurrency ceilings. Deliberately not part of any profile: one
// authority per number, digest-covered and rebind-guarded. The reserve is a
// lockout guard for the single human-facing identity, never a general allowance.
export const LimitsSchema = z.strictObject({
  maxActiveAttempts: z.number().int().min(1).max(256),
  reservedAttempts: z.number().int().min(0).max(1),
  // Message retention: processed messages beyond this cap are pruned, oldest first. Unread
  // mail is never pruned. Optional: absent means 200 000 (applied in code, so user documents
  // are never rewritten with a default).
  maxStoredMessages: z.number().int().min(1_000).max(10_000_000).optional(),
  // Room retention: fully processed room messages beyond this cap are pruned; unread
  // deliveries are never pruned. Absent means 100 000.
  maxStoredRoomMessages: z.number().int().min(1_000).max(10_000_000).optional(),
});
export type Limits = z.infer<typeof LimitsSchema>;
