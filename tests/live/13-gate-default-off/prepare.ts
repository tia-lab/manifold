import { randomUUID } from 'node:crypto';
import { prepareLocalRoot } from '../fixture.ts';
const root = prepareLocalRoot('13-gate-default-off', {
  projectId: 'live_gate_' + randomUUID().slice(0, 8),
  agents: ['lead', 'worker1'], maxAttempts: 8,
}, '13-gate-default-off/root');
console.log(JSON.stringify({ root }));
