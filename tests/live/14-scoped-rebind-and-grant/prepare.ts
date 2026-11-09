import { randomUUID } from 'node:crypto';
import { prepareLocalRoot } from '../fixture.ts';
const root = prepareLocalRoot('14-scoped-rebind-and-grant', {
  projectId: 'live_rebind_' + randomUUID().slice(0, 8),
  agents: ['lead1', 'w1', 'w2'], crew: true, maxAttempts: 10,
}, '14-scoped-rebind-and-grant/root');
console.log(JSON.stringify({ root }));
