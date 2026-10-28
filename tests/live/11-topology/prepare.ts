import { randomUUID } from 'node:crypto';
import { prepareLocalRoot } from '../fixture.ts';
const root = prepareLocalRoot('11-topology', {
  projectId: 'live_topo_' + randomUUID().slice(0, 8),
  agents: ['lead1', 'w1', 'w2'], hub: true, maxAttempts: 10,
}, '11-topology/root');
console.log(JSON.stringify({ root }));
