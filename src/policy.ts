import { createHash } from 'node:crypto';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ManifestSchema } from './types/policy.ts';
import type { Agent, Manifest, Workspace } from './types/policy.ts';
import { ManifoldError, requireThat } from './errors.ts';

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.entries(value).filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([k, v]) => JSON.stringify(k) + ':' + canonical(v)).join(',') + '}';
  }
  return JSON.stringify(value);
}
export const digest = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');
// Reserved non-agent sender used for system control traffic. Policies may not
// declare it as an agent or role id.
export const CONTROL_SENDER = 'control';

export function safePath(root: string, path: string): string {
  const target = resolve(root, path);
  const rel = relative(root, target);
  requireThat(rel !== '..' && !rel.startsWith('..' + sep), 'DENIED', 'Path is outside the canonical project.');
  let current = root;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    try {
      const stat = lstatSync(current);
      requireThat(!stat.isSymbolicLink(), 'DENIED', 'Symlinks in policy/state paths are not allowed.');
      requireThat(stat.isDirectory() || stat.isFile(), 'DENIED', 'Policy/state paths must be regular files or directories.');
      requireThat(current === target || stat.isDirectory(), 'DENIED', 'Invalid state path.');
    } catch (error) {
      if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error;
    }
  }
  return target;
}
// Reserved workspace root name for the primary project root. Declared roots may
// not reuse it: the primary stays the sole owner of config, state and the DB.
export const PRIMARY_ROOT_NAME = 'primary';
const WORKSPACE_STATE_DIR = '.pi/manifold';
const TRAVERSAL = /(^|[\\/])\.\.([\\/]|$)/;

export interface WorkspaceConfig {
  /** Primary project root; the only location of config, state and the database. */
  root: string;
  /** Optional multi-root declaration; absent keeps single-root behavior. */
  workspace?: Workspace | undefined;
}

export interface WorkspaceRoots {
  /** Realpath of the primary project root. */
  readonly primary: string;
  /** Realpath'd root paths by name; it always includes PRIMARY_ROOT_NAME. */
  readonly roots: ReadonlyMap<string, string>;
}

function contains(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}

function resolveExisting(path: string): string {
  try { return realpathSync(path); }
  catch { return path; }
}

// Validate one declared root directory, failing closed with INVALID_REQUEST.
function workspaceDirectory(path: string, declared: string): string {
  let stat: Stats | undefined;
  try { stat = statSync(path, { throwIfNoEntry: false }); }
  catch { stat = undefined; }
  requireThat(stat, 'INVALID_REQUEST', 'Workspace root does not exist: ' + declared + '.');
  requireThat(stat.isDirectory(), 'INVALID_REQUEST', 'Workspace root is not a directory: ' + declared + '.');
  try { return realpathSync(path); }
  catch { throw new ManifoldError('INVALID_REQUEST', 'Workspace root cannot be resolved: ' + declared + '.'); }
}

/**
 * Resolve the declared workspace roots once, relative to the primary project
 * root. With no workspace block this returns the primary root alone, so the
 * default single-root contract is unchanged. Secondary roots are claim/launch
 * targets only; the primary remains the sole authority.
 */
export function resolveWorkspaceRoots(config: WorkspaceConfig): WorkspaceRoots {
  let primary: string;
  try { primary = projectRoot(config.root); }
  catch { throw new ManifoldError('INVALID_REQUEST', 'Primary project root is not resolvable.'); }
  const primaryStat = statSync(primary, { throwIfNoEntry: false });
  requireThat(primaryStat?.isDirectory(), 'INVALID_REQUEST', 'Primary project root is not a directory.');
  const roots = new Map<string, string>([[PRIMARY_ROOT_NAME, primary]]);
  if (!config.workspace) return { primary, roots };
  const stateDir = resolveExisting(join(primary, WORKSPACE_STATE_DIR));
  for (const declared of config.workspace.roots) {
    requireThat(declared.name !== PRIMARY_ROOT_NAME, 'INVALID_REQUEST',
      'Workspace root name ' + PRIMARY_ROOT_NAME + ' is reserved for the primary root.');
    requireThat(!roots.has(declared.name), 'INVALID_REQUEST',
      'Duplicate workspace root name: ' + declared.name + '.');
    requireThat(!TRAVERSAL.test(declared.path), 'INVALID_REQUEST',
      'Workspace root path must not contain a traversal segment: ' + declared.path + '.');
    const candidate = isAbsolute(declared.path) ? declared.path : resolve(primary, declared.path);
    const resolved = workspaceDirectory(candidate, declared.path);
    requireThat(!contains(resolved, stateDir) && !contains(stateDir, resolved), 'INVALID_REQUEST',
      'Workspace root must not overlap the Manifold state directory: ' + declared.path + '.');
    roots.set(declared.name, resolved);
  }
  return { primary, roots };
}

/**
 * Apply the safePath containment check to a path inside a named workspace root.
 * Unknown root names fail closed with INVALID_REQUEST; escapes and symlink
 * components are refused exactly as safePath refuses them.
 */
export function safeWorkspacePath(roots: WorkspaceRoots, rootName: string, relPath: string): string {
  const root = roots.roots.get(rootName);
  requireThat(root !== undefined, 'INVALID_REQUEST', 'Unknown workspace root: ' + rootName + '.');
  requireThat(typeof relPath === 'string' && relPath.length > 0, 'INVALID_REQUEST',
    'Workspace path must be a non-empty string.');
  return safePath(root, relPath);
}

export function validatePolicy(input: unknown): Manifest {
  const policy = ManifestSchema.parse(input);
  requireThat(!Object.hasOwn(policy.roles, CONTROL_SENDER), 'INVALID_REQUEST',
    'Reserved control identity cannot be declared as a role.');
  for (const agent of policy.agents)
    requireThat(agent.id !== CONTROL_SENDER, 'INVALID_REQUEST',
      'Reserved control identity cannot be declared as an agent.');
  const agents = new Map(policy.agents.map(a => [a.id, a]));
  requireThat(agents.size === policy.agents.length && new Set(policy.teamIds).size === policy.teamIds.length,
    'INVALID_REQUEST', 'Duplicate agent or team IDs.');
  requireThat(Object.hasOwn(policy.roles, policy.humanFacingRole), 'INVALID_REQUEST', 'Unknown human-facing role.');
  // One owner channel. The role is configurable; the number of agents holding it is not,
  // otherwise two identities could both pass isOwner() and act as the owner.
  requireThat(policy.agents.filter(agent => agent.role === policy.humanFacingRole).length <= 1,
    'INVALID_REQUEST', 'More than one human-facing agent.');
  for (const role of Object.values(policy.roles)) for (const route of role.sendTo) {
    requireThat(Object.hasOwn(policy.roles, route.role), 'INVALID_REQUEST', 'Unresolved route role.');
  }
  for (const agent of policy.agents) {
    requireThat(Object.hasOwn(policy.roles, agent.role) && policy.teamIds.includes(agent.team),
      'INVALID_REQUEST', 'Unresolved agent role/team.');
    const seen = new Set<string>([agent.id]);
    let parent = agent.parentId;
    while (parent) {
      requireThat(agents.has(parent) && !seen.has(parent), 'INVALID_REQUEST', 'Unresolved or cyclic reporting parent.');
      seen.add(parent);
      parent = agents.get(parent)!.parentId;
    }
  }
  return policy;
}
export function projectRoot(path: string): string { return realpathSync(path); }
export function findAgent(policy: Manifest, id: string): Agent {
  const agent = policy.agents.find(a => a.id === id);
  requireThat(agent, 'DENIED', 'Agent is not a project member.');
  return agent;
}
export function canSend(policy: Manifest, sender: string, recipient: string): boolean {
  const from = findAgent(policy, sender), to = findAgent(policy, recipient);
  return policy.roles[from.role].sendTo.some(route => route.role === to.role &&
    (route.scope === 'project' || from.team === to.team));
}
export function permitSend(policy: Manifest, sender: string, recipient: string): void {
  requireThat(canSend(policy, sender, recipient), 'DENIED', 'Directed role/team route is not permitted.');
}
