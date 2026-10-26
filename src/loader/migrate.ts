import { realpathSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { ManifoldError, requireThat } from '../errors.ts';
import { digest, loadPolicy, projectRoot, validatePolicy } from '../policy.ts';
import { loadTeamsBlueprint, teamsBlueprintDigest, validateTeamsBlueprintPolicy } from '../teams-blueprint.ts';
import type { Manifest } from '../types/policy.ts';
import type { TeamsBlueprint, LaunchProfile } from '../types/org.ts';
import type { Profile } from '../types/profile.ts';
import { profileCachePath, writeCachedProfile } from './cache.ts';
import { expandProfile } from './expand.ts';
import { PointerSchema } from './index.ts';
import type { ProfilePointer } from './index.ts';
import { readOptionalRegularFile } from './paths.ts';
import { validateProfile } from './schema.ts';

const POINTER_PATH = '.pi/manifold/project.json';
const POINTER_LIMIT = 64 * 1024;

export interface MigrationTarget {
  manifest: Manifest;
  teams: TeamsBlueprint | undefined;
  policyDigest: string;
  blueprintDigest: string;
}

export interface LegacyProfileExport {
  projectId: string;
  pointerProjectId: string | null;
  profile: Profile;
  profileBytes: Buffer;
  legacyManifest: Manifest;
  legacyTeams: TeamsBlueprint | undefined;
  expandedManifest: Manifest;
  expandedTeams: TeamsBlueprint | undefined;
  legacyPolicyDigest: string;
  legacyBlueprintDigest: string;
  target: MigrationTarget;
}

export interface PreparedLegacyMigration extends LegacyProfileExport {
  profileSha256: string;
  cachePath: string;
}

function readPointer(root: string): ProfilePointer | null {
  const bytes = readOptionalRegularFile(root, POINTER_PATH, POINTER_LIMIT);
  if (!bytes) return null;
  let value: unknown;
  try { value = JSON.parse(bytes.toString('utf8')); }
  catch { throw new ManifoldError('INVALID_REQUEST', 'Project pointer is not valid JSON.'); }
  const parsed = PointerSchema.safeParse(value);
  if (!parsed.success) throw new ManifoldError('INVALID_REQUEST', 'Invalid project pointer.');
  return parsed.data;
}

function portableCwd(root: string, cwd: string): string {
  let resolved: string;
  try { resolved = realpathSync(cwd); }
  catch { throw new ManifoldError('INVALID_REQUEST', 'Launch profile cwd is not readable.'); }
  const rel = relative(root, resolved);
  requireThat(rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)),
    'INVALID_REQUEST', 'Launch profile cwd is outside the canonical project.');
  return rel === '' ? '.' : rel;
}

function portableLaunchProfiles(root: string, profiles: Record<string, LaunchProfile>):
Record<string, LaunchProfile> {
  return Object.fromEntries(Object.entries(profiles).map(([id, profile]) => [
    id, { ...profile, cwd: portableCwd(root, profile.cwd) },
  ]));
}

function compactTeams(root: string, teams: TeamsBlueprint): NonNullable<Profile['teams']> {
  return {
    templates: teams.templates,
    ...(teams.taskKinds ? { taskKinds: teams.taskKinds } : {}),
    ...(teams.caps ? { caps: teams.caps } : {}),
    ...(teams.permissions ? { permissions: teams.permissions } : {}),
    ...(teams.launchProfiles ? { launchProfiles: portableLaunchProfiles(root, teams.launchProfiles) } : {}),
    ...(teams.deadlines ? { deadlines: teams.deadlines } : {}),
  };
}

// Export/preparation only. Pointer/lock/journal writes, rebind, recovery and
// command/history orchestration belong to the task 8 transaction owner.
export function exportLegacyProfile(rootInput: string): LegacyProfileExport {
  const root = projectRoot(rootInput);
  const pointer = readPointer(root);
  if (pointer) {
    requireThat(pointer.active === null, 'CONFLICT',
      'Migration requires no active profile; run /manifold-profile status/recover before migrating.');
  }
  const legacyManifest = loadPolicy(root);
  const legacyTeams = loadTeamsBlueprint(root, legacyManifest.teams);
  if (legacyTeams) validateTeamsBlueprintPolicy(legacyTeams, legacyManifest);
  if (pointer) {
    requireThat(pointer.projectId === legacyManifest.projectId, 'CONFLICT',
      'Project pointer and legacy manifest have different project ids; refusing migration.');
  }
  const projectId = pointer?.projectId ?? legacyManifest.projectId;
  const profile = validateProfile({
    format: 1,
    humanFacingRole: legacyManifest.humanFacingRole,
    roles: legacyManifest.roles,
    teamIds: legacyManifest.teamIds,
    agents: legacyManifest.agents,
    maxActiveAttempts: legacyManifest.maxActiveAttempts,
    connection: legacyManifest.connection,
    ...(legacyTeams ? { teams: compactTeams(root, legacyTeams) } : {}),
  });
  const profileBytes = Buffer.from(JSON.stringify(profile), 'utf8');
  const expanded = expandProfile(profile, projectId, root);
  const legacyWithoutTeams = validatePolicy({ ...legacyManifest, teams: false });
  requireThat(digest(expanded.manifest) === digest(legacyWithoutTeams), 'STORAGE_UNAVAILABLE',
    'Legacy manifest export does not round-trip.');
  requireThat(teamsBlueprintDigest(expanded.teams) === teamsBlueprintDigest(legacyTeams),
    'STORAGE_UNAVAILABLE', 'Legacy blueprint export does not round-trip.');
  const policyDigest = digest(expanded.manifest);
  const blueprintDigest = teamsBlueprintDigest(expanded.teams);
  return {
    projectId,
    pointerProjectId: pointer?.projectId ?? null,
    profile,
    profileBytes,
    legacyManifest,
    legacyTeams,
    expandedManifest: expanded.manifest,
    expandedTeams: expanded.teams,
    legacyPolicyDigest: digest(legacyManifest),
    legacyBlueprintDigest: teamsBlueprintDigest(legacyTeams),
    target: { manifest: expanded.manifest, teams: expanded.teams, policyDigest, blueprintDigest },
  };
}

export function prepareLegacyMigration(rootInput: string): PreparedLegacyMigration {
  const exported = exportLegacyProfile(rootInput);
  const root = projectRoot(rootInput);
  const profileSha256 = writeCachedProfile(root, exported.profileBytes);
  return {
    ...exported,
    profileSha256,
    cachePath: profileCachePath(root, profileSha256),
  };
}
