import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertFresh, writeProject } from '../fixture.ts';

const root = join(import.meta.dirname, 'root');
assertFresh(root);
const projectId = writeProject(root, { projectId: 'live_broker_refusal_' + randomUUID().slice(0, 8), teams: false });
console.log(JSON.stringify({ root, projectId }));
