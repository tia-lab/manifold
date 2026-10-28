import { randomUUID } from 'node:crypto';
import { prepareLocalRoot, liveRoot } from '../fixture.ts';

const projectId = 'live_activation_' + randomUUID().slice(0, 8);
prepareLocalRoot('02-connected', { projectId, teams: false }, '02-activation-connect/root');
prepareLocalRoot('02-unreachable', { projectId, teams: false }, '02-activation-connect/root-unreachable');
console.log(JSON.stringify({ roots: { connected: liveRoot('02-connected'),
  unreachable: liveRoot('02-unreachable') }, projectId }));
