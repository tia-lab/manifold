import { randomUUID } from 'node:crypto';
import { prepareLocalRoot } from '../fixture.ts';
const root = prepareLocalRoot('15-priority-interrupt', {
  projectId: 'live_priority_' + randomUUID().slice(0, 8),
  agents: ['lead1', 'w1', 'w2'], crew: true, canInterrupt: true, maxAttempts: 10,
}, '15-priority-interrupt/root');
console.log(JSON.stringify({ root }));
