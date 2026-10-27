import { z } from 'zod';

// Project-level concurrency ceilings. Deliberately not part of any profile: one
// authority per number, digest-covered and rebind-guarded. The reserve is a
// lockout guard for the single human-facing identity, never a general allowance.
export const LimitsSchema = z.strictObject({
  maxActiveAttempts: z.number().int().min(1).max(256),
  reservedAttempts: z.number().int().min(0).max(1),
});
export type Limits = z.infer<typeof LimitsSchema>;
