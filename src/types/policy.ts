import { z } from 'zod';

export const Id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const EnvName = z.string().regex(/^[A-Z_][A-Z0-9_]{0,63}$/);
export const ActivationSchema = z.strictObject({ agentId: Id, root: z.string().min(1).max(4096), servers: z.string().min(1).max(32768).optional() });
export const AgentSchema = z.strictObject({
  id: Id, role: Id, team: Id, parentId: Id.optional(),
});
export const ConnectionSchema = z.strictObject({
  serversEnv: EnvName,
  auth: z.discriminatedUnion('mode', [
    z.strictObject({ mode: z.literal('none') }),
    z.strictObject({ mode: z.literal('token'), tokenEnv: EnvName }),
    z.strictObject({ mode: z.literal('creds'), fileEnv: EnvName }),
  ]),
});
export const ManifestSchema = z.strictObject({
  version: z.literal(1), projectId: Id, humanFacingRole: Id,
  roles: z.record(Id, z.strictObject({
    sendTo: z.array(z.strictObject({
      role: Id, scope: z.enum(['same-team', 'project']),
    })).max(64).default([]),
  })).refine(r => Object.keys(r).length > 0 && Object.keys(r).length <= 64),
  // Team management selector: false = communication only (no teams file), true = the
  // canonical .pi/manifold/teams.json, string = that safe in-root path. Fails closed.
  teams: z.union([z.boolean(), z.string().min(1).max(4096)]).default(false),
  teamIds: z.array(Id).min(1).max(64),
  agents: z.array(AgentSchema).min(1).max(256),
  maxActiveAttempts: z.number().int().min(1).max(256).default(8),
  connection: ConnectionSchema,
});
export type Agent = z.infer<typeof AgentSchema>;
export type Manifest = z.infer<typeof ManifestSchema>;
export type ConnectionProfile = z.infer<typeof ConnectionSchema>;
