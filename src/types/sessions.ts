import { z } from 'zod';

export const AttentionStatusSchema = z.strictObject({
  paused: z.boolean(), pendingRevision: z.number().int().min(0),
  announcedRevision: z.number().int().min(0), stopped: z.boolean(),
});
export type AttentionStatus = z.infer<typeof AttentionStatusSchema>;
export type AttentionHost = {
  isIdle: () => boolean;
  notice: (revision: number) => void;
  status: (state: AttentionStatus) => void;
};
