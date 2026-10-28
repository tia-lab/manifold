import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ManifoldError, requireThat } from './errors.ts';
import { projectRoot } from './policy.ts';
import { InlineProjectSchema } from './types/profile.ts';

export function projectGuidance(projectId: string): string {
  return [
    '# Manifold project',
    '',
    'Created by /manifold-init. This root is the Manifold project scope.',
    '',
    '- Configuration: .pi/manifold/project.json (project ' + projectId + ')',
    '- State: .pi/manifold/state/manifold.sqlite (runtime; never edit by hand)',
    '- Sessions: .pi/manifold/sessions/<agent>/ (created at launch)',
    '',
    '## Start',
    '1. Set MANIFOLD_NATS_SERVERS to a reachable broker (required at activation).',
    '2. Activate: /manifold-activate {"agentId":"<id>","root":"<this root>"}.',
    '3. Ask whoami: identity, permissions, teams, open assignments, capacity.',
    '4. Team declarations live in project.json under "teams"; compose only from declared templates.',
    '',
    '## Tool contract (essentials)',
    'One tool, one JSON object per call, "op" required. Every mutation carries a stable requestId',
    '(1-64 of A-Za-z0-9_-); a retry reuses it with identical input. Identifiers come from results,',
    'never from prose. conversationId is yours to choose for a new thread; reuse it for replies.',
    'Accepted means committed, not delivered; ack the exact messageId after processing. Never sleep',
    'or poll waiting for a peer: the system wakes you. Unread mail is never pruned.',
    '',
    'Common calls:',
    '  {"op":"whoami"}',
    '  {"op":"org.assignments"}                      copy the id, follow nextAction',
    '  {"op":"send","requestId":"s1","to":"peer","conversationId":"t1","body":"..."}',
    '  {"op":"ack","requestId":"a1","messageId":"<id>"}',
    '  {"op":"report","requestId":"r1","assignment":"<id>","evidence":"..."}',
    '  {"op":"finalize","requestId":"f1","assignment":"<id>","decision":"accept"}',
    '  {"op":"complete","requestId":"c1","assignment":"<id>","evidence":"..."}',
    '  {"op":"team.compose","requestId":"c1","template":"<declared>","size":2,"reason":"...","launch":true}',
    '  {"op":"team.scale","requestId":"g1","team":"<id>","add":{"agent":"<id>","role":"<slot>"},"reason":"grow","launch":true}',
    '',
    'Errors: INVALID_REQUEST - fix the named field, retry the same requestId. DENIED - read whoami',
    'and org.assignments, do not retry. LIMIT - capacity; shrink, retire or ask the accountable',
    'member. CONFLICT - state moved; re-read. STALE_POLICY / STALE_ATTEMPT - the operator reconciles.',
    'TRANSPORT_DEGRADED - report; durable mail still exists.',
    '',
    '## Full reference',
    'The Manifold package ships USAGE.md and examples/project.example.json plus',
    'examples/project.teams.example.json (team blueprint: templates, caps, permissions); Pi loads',
    'the manifold and manifold-organizer skills automatically. This file is the project-local',
    'fallback when those package files are not reachable.',
    '',
  ].join('\n');
}

// A minimal, valid project document: one agent on the owner channel, no teams. Declaring teams
// is a separate owner-path edit; activation never scaffolds anything.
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
  // Self-contained, project-local reference. Agents in this project may not be able to read the
  // Manifold package files, so the essentials live here; the package keeps the full USAGE.
  const readme = join(directory, 'README.md');
  if (!existsSync(readme)) writeFileSync(readme, projectGuidance(projectId), { mode: 0o600 });
  return { path, projectId, readme };
}
