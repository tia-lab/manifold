import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { Id, ManifestSchema } from './policy.ts';
import { LaunchProfileSchema, TeamsBlueprintSchema } from './org.ts';
import { LimitsSchema } from './limits.ts';
import { IssueConfigSchema } from './issue.ts';

// Compact profile format 1. projectId is injected by the caller from the project
// pointer; the profile itself never carries one.
const RelativeLaunchCwd = z.string().min(1).max(4096).default('.').refine(
  value => !isAbsolute(value) && !value.split(/[\\/]/).includes('..'),
  'Launch cwd must be relative and inside the project.'
);

// Reuse every launch field and field-level refinement; only cwd changes shape.
// The object-level pane/tab refinement is re-applied because .shape cannot carry it.
export const PortableLaunchProfileSchema = z.strictObject({
  ...LaunchProfileSchema.shape,
  cwd: RelativeLaunchCwd,
  /** Optional declared workspace root; omitted means the primary project root. */
  root: Id.optional(),
}).refine(value => !(value.pane && (value.tab || value.newTab)),
  'A launch profile either pins a pane or provisions one, never both.')
  // A root-scoped profile launches inside that named root. The portable cwd stays
  // relative to the primary root during expansion, so only "." can express it
  // without a phantom primary-side directory; subpaths await root-aware expansion.
  .refine(value => !(value.root && value.cwd !== '.'),
    'A root-scoped launch profile must use cwd "."; the named workspace root is the launch cwd.');

export const PortableLaunchProfilesSchema = z.record(Id, PortableLaunchProfileSchema)
  .refine(value => Object.keys(value).length <= 64, 'At most 64 launch profiles.');

export const ProfileTeamsSchema = z.strictObject({
  templates: TeamsBlueprintSchema.shape.templates,
  taskKinds: TeamsBlueprintSchema.shape.taskKinds.optional(),
  caps: TeamsBlueprintSchema.shape.caps.optional(),
  permissions: TeamsBlueprintSchema.shape.permissions.optional(),
  launchProfiles: PortableLaunchProfilesSchema.optional(),
  deadlines: TeamsBlueprintSchema.shape.deadlines,
});

export const ProfileSchema = z.strictObject({
  format: z.literal(1),
  humanFacingRole: ManifestSchema.shape.humanFacingRole,
  roles: ManifestSchema.shape.roles,
  teamIds: ManifestSchema.shape.teamIds,
  agents: ManifestSchema.shape.agents,
  connection: ManifestSchema.shape.connection,
  /** Omitted means communication only; there is no boolean or path selector here. */
  teams: ProfileTeamsSchema.optional(),
  /** Optional agent feedback channel; absent means disabled. */
  issue: IssueConfigSchema.optional(),
});

export type Profile = z.infer<typeof ProfileSchema>;
export type ProfileTeams = z.infer<typeof ProfileTeamsSchema>;
export type PortableLaunchProfile = z.infer<typeof PortableLaunchProfileSchema>;

// Unified inline config.json: the compact profile plus the project identity the
// pointer used to supply. The strict object rejects reference-only active/profiles.
export const InlineProjectSchema = z.strictObject({
  ...ProfileSchema.shape,
  projectId: Id,
  /** Project-level ceilings; never part of a profile. */
  limits: LimitsSchema,
});
export type InlineProject = z.infer<typeof InlineProjectSchema>;
