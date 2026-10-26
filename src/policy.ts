import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { ManifestSchema } from './types/policy.ts';
import type { Agent, Manifest } from './types/policy.ts';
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
export const CONFIG_PATH = '.pi/manifold/config.json';
export const TEAMS_BLUEPRINT_PATH = '.pi/manifold/teams.json';
export const teamsBlueprintFile = (root: string) => safePath(root, TEAMS_BLUEPRINT_PATH);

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
export function loadPolicy(root: string): Manifest {
  const file = safePath(root, CONFIG_PATH);
  requireThat(lstatSync(file).isFile() && lstatSync(file).size <= 131072, 'INVALID_REQUEST', 'Manifest must be a regular file of at most 128 KiB.');
  try { return validatePolicy(JSON.parse(readFileSync(file, 'utf8'))); }
  catch (error) {
    if (error instanceof ManifoldError) throw error;
    throw new ManifoldError('INVALID_REQUEST', 'Invalid project manifest.');
  }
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
