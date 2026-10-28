import { z } from 'zod';

export const AttentionStatusSchema = z.strictObject({
  paused: z.boolean(), pendingRevision: z.number().int().min(0),
  announcedRevision: z.number().int().min(0), stopped: z.boolean(),
  pausedReason: z.enum(['operator', 'notice-failure']).nullable().optional(),
  retryAttempt: z.number().int().min(0).optional(),
  nextRetryAt: z.number().int().min(0).nullable().optional(),
  lastError: z.string().nullable().optional(),
});
export type AttentionStatus = z.infer<typeof AttentionStatusSchema>;
export type AttentionHost = {
  isIdle: () => boolean;
  notice: (revision: number) => void;
  status: (state: AttentionStatus) => void;
  hasUnread?: () => boolean;
};
