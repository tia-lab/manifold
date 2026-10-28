import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertFresh, writeProject } from '../fixture.ts';

const base = import.meta.dirname;
const projectId = 'live_activation_' + randomUUID().slice(0, 8);
const roots = { connected: join(base, 'root'), unreachable: join(base, 'root-unreachable') };
for (const root of Object.values(roots)) {
  assertFresh(root);
  writeProject(root, { projectId, teams: false });
}
console.log(JSON.stringify({ roots, projectId }));
