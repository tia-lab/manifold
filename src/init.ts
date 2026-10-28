import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ManifoldError, requireThat } from './errors.ts';
import { projectRoot } from './policy.ts';
import { InlineProjectSchema } from './types/profile.ts';

// A minimal, valid project document: one agent on the owner channel, no teams, no profiles.
// Deliberately explicit (operator runs /manifold-init); activation stays fail-closed.
export function initProject(root: string, input: {
  agentId: string; role: string; projectId?: string; serversEnv?: string;
}): { path: string; projectId: string; readme: string } {
  const canonical = projectRoot(root);
  const directory = join(canonical, '.pi/manifold');
  const path = join(directory, 'project.json');
  requireThat(!existsSync(path), 'CONFLICT',
    'A Manifold configuration already exists at ' + path + '; edit it in place or choose another root.');
  const slug = basename(canonical).replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'project';
  const projectId = input.projectId ?? slug + '-' + randomUUID().slice(0, 8);
  const parsed = InlineProjectSchema.safeParse({
    format: 1,
    projectId,
    humanFacingRole: input.role,
    roles: { [input.role]: { sendTo: [] } },
    teamIds: ['main'],
    agents: [{ id: input.agentId, role: input.role, team: 'main' }],
    connection: { serversEnv: input.serversEnv ?? 'MANIFOLD_NATS_SERVERS', auth: { mode: 'none' } },
    limits: { maxActiveAttempts: 8, reservedAttempts: 1 },
  });
  if (!parsed.success) throw new ManifoldError('INVALID_REQUEST',
    'Invalid project: ' + parsed.error.issues.slice(0, 3)
      .map(issue => (issue.path.join('.') || 'project') + ': ' + issue.message).join('; '));
  const project = parsed.data;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(project, null, 2) + '\n', { mode: 0o600 });
  // A short, project-local pointer. The canonical reference (USAGE, examples) ships with
  // the Manifold package; copying it into every project would only duplicate and drift.
  const readme = join(directory, 'README.md');
  if (!existsSync(readme)) writeFileSync(readme, [
    '# Manifold project',
    '',
    'Created by /manifold-init. This root is the Manifold project scope.',
    '',
    '- Configuration: .pi/manifold/project.json (project ' + projectId + ')',
    '- State: .pi/manifold/state/manifold.sqlite (runtime; never edit by hand)',
    '- Sessions: .pi/manifold/sessions/<agent>/ (created at launch)',
    '',
    '## Next steps',
    '1. Point the session at a reachable broker: MANIFOLD_NATS_SERVERS.',
    '2. Activate: /manifold-activate {"agentId":"<id>","root":"<this root>"}.',
    '3. Read whoami for your permissions; compose only from declared templates.',
    '',
    '## Docs shipped with the Manifold package',
    '- USAGE.md - configuration, every operation and the commands.',
    '- examples/project.example.json - minimal project.',
    '- examples/project.teams.example.json - team blueprint (templates, caps, permissions).',
    '- Skills: manifold (tool contract) and manifold-organizer (staffing/lifecycle conduct).',
    '',
    'Hard rules: one op per call; identifiers come from results; accepted is not delivered;',
    'unread mail is never pruned.',
    '',
  ].join('\n'), { mode: 0o600 });
  return { path, projectId, readme };
}
