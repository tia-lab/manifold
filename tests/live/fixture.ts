import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

// Shared fixture for the live tests: a current-format project root (config.json inline),
// the project-local extension shim (so a pane whose cwd is the test root loads Manifold),
// session dirs and a logs dir. No Store open, no writes outside the test root.
export const REPO = dirname(dirname(dirname(new URL(import.meta.url).pathname)));

export interface FixtureOptions {
  projectId: string;
  agents?: string[];
  observer?: boolean;
  reservedAttempts?: number;
  crew?: boolean;
  maxAttempts?: number;
  perOwnerQuota?: number;
  pm?: boolean;
  hub?: boolean;
  delegateLead?: boolean;
  teams?: boolean;
  // Additive (Pillar 1 live test 15): give the lead role the canInterrupt capability. Default
  // false, so every existing live test emits exactly the config it emitted before.
  canInterrupt?: boolean;
}

const role = (sendTo: Array<{ role: string; scope: 'same-team' | 'project' }>) => ({ sendTo });

export function writeProject(root: string, options: FixtureOptions): string {
  const agents = options.agents ?? ['lead', 'worker1'];
  const observer = options.observer ? [{ id: 'observer', role: 'observer', team: 'core' }] : [];
  mkdirSync(join(root, '.pi/manifold/sessions'), { recursive: true });
  mkdirSync(join(root, '.pi/manifold/state'), { recursive: true });
  mkdirSync(join(root, 'logs'), { recursive: true });
  mkdirSync(join(root, '.pi/extensions'), { recursive: true });
  // The panes must actually have the skill: Pi discovers project skills from <cwd>/.pi/skills.
  mkdirSync(join(root, '.pi/skills'), { recursive: true });
  for (const skill of ['manifold', 'manifold-organizer']) {
    const link = join(root, '.pi/skills', skill);
    rmSync(link, { recursive: true, force: true });
    symlinkSync(join(REPO, 'skills', skill), link, 'dir');
  }
  for (const agent of [...agents, ...observer.map(entry => entry.id)])
    mkdirSync(join(root, '.pi/manifold/sessions', agent), { recursive: true });
  // The extension entry point is the repo's shim, addressed relatively from this root.
  const shim = join(root, '.pi/extensions/manifold.ts');
  writeFileSync(shim, 'export { default } from ' +
    JSON.stringify(relative(dirname(shim), join(REPO, 'src/extension.ts'))) + ';\n');
  const workerRoutes = [
    { role: 'lead', scope: 'same-team' as const },
    ...(options.observer ? [{ role: 'observer', scope: 'project' as const }] : []),
  ];
  const delivery = options.teams === false ? undefined : {
    templates: {
      ...(options.hub ? { hub: {
        memberSlots: [{ role: 'lead', count: 1, profile: 'p' }, { role: 'worker', count: 2, profile: 'p' }],
        topology: { mode: 'hub', convergerRole: 'lead' },
        bounds: { minMembers: 2, maxMembers: 3, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['hub'], retirePolicy: { mode: 'idle' },
      } } : {}),
      ...(options.crew ? { crew: {
        // A delegate-led crew uses its own team-lead role (like the shipped pm profile), never
        // the human-facing 'lead' role: there is exactly one owner-channel agent per project.
        memberSlots: [{ role: options.delegateLead ? 'pm' : 'lead', count: 1, profile: 'p' },
          { role: 'worker', count: 2, maxCount: 3, profile: 'p' }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 3, maxConcurrentAssignments: 3 },
        acceptedTaskKinds: ['crew'], retirePolicy: { mode: 'idle' },
      } } : {}),
      pipeline: {
        memberSlots: [{ role: 'lead', count: 1, profile: 'p' }, { role: 'worker', count: 1, profile: 'p' }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 2, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'idle' },
      },
    },
    taskKinds: { implement: { template: 'pipeline' },
      ...(options.crew ? { crew: { template: 'crew' } } : {}),
      ...(options.hub ? { hub: { template: 'hub' } } : {}) },
    caps: { maxTeams: 8, maxMembersPerTeam: 3, maxActiveAssignments: 16, maxTeamsPerOwner: options.perOwnerQuota ?? 4,
      maxClaimsPerAssignment: 4, meshMaxRounds: 3 },
    permissions: {
      lead: { mayAssign: true, mayDispatch: true, ...(options.canInterrupt ? { canInterrupt: true } : {}),
        compose: { templates: [...['pipeline'], ...(options.crew ? ['crew'] : []), ...(options.hub ? ['hub'] : [])] },
        scale: { templates: [...['pipeline'], ...(options.crew ? ['crew'] : []), ...(options.hub ? ['hub'] : [])], scope: 'all' }, retireOwn: 'all' },
      ...(options.pm ? { pm: { mayAssign: true, mayDispatch: true,
        compose: { templates: ['crew'] }, scale: { templates: ['crew'], scope: 'own' }, retireOwn: 'own' } } : {}),
      worker: options.hub ? { mayAssign: true } : {},
    },
    launchProfiles: {
      p: { kind: 'pi', executable: 'pi', model: 'deepseek/deepseek-flash', cwd: '.',
        arguments: ['--thinking', 'low'], timeoutMs: 120_000 },
    },
  };
  const project = {
    format: 1,
    projectId: options.projectId,
    humanFacingRole: 'lead',
    roles: {
      lead: role([{ role: 'worker', scope: 'same-team' }, ...(options.observer
        ? [{ role: 'observer', scope: 'project' as const }] : [])]),
      worker: role(workerRoutes),
      observer: role([]),
      ...(options.pm ? { pm: role([{ role: 'lead', scope: 'project' as const }]) } : {}),
    },
    teamIds: ['core'],
    agents: [
      // Any id starting with 'lead' gets the lead role, so a delegate can staff more than one
      // crew with a distinct converger each.
      ...agents.map(id => ({ id, role: id.startsWith('lead') ? 'lead' : 'worker', team: 'core' })),
      ...observer,
      ...(options.pm ? [{ id: 'pm', role: 'pm', team: 'core' }] : []),
    ],
    limits: { maxActiveAttempts: options.maxAttempts ?? 20, reservedAttempts: options.reservedAttempts ?? 1 },
    connection: { serversEnv: 'MANIFOLD_NATS_SERVERS', auth: { mode: 'none' } },
    ...(delivery ? { teams: delivery } : {}),
  };
  writeFileSync(join(root, '.pi/manifold/config.json'), JSON.stringify(project, null, 2) + '\n');
  return options.projectId;
}

export function assertFresh(root: string): void {
  if (existsSync(join(root, '.pi/manifold/state/manifold.sqlite')))
    throw new Error('Refusing a reused root: ' + root + ' already has a state database.');
}

// Live roots must live on a local filesystem: on the /media mount the WAL/SHM inodes of a
// project opened by several panes were unlinked underneath them, so commits became invisible.
// The test directory keeps a symlink at <test>/root -> the local root for stable paths.
export function liveRoot(name: string): string {
  return join(tmpdir(), 'manifold-live', name);
}
export function prepareLocalRoot(name: string,
  options: Omit<FixtureOptions, 'projectId'> & { projectId: string }, linkPath = name + '/root'): string {
  const root = liveRoot(name);
  assertFresh(root);
  writeProject(root, options);
  const link = join(dirname(new URL(import.meta.url).pathname), linkPath);
  mkdirSync(dirname(link), { recursive: true });
  rmSync(link, { recursive: true, force: true });
  symlinkSync(root, link, 'dir');
  return root;
}
