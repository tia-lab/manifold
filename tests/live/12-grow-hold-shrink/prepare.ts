import { randomUUID } from 'node:crypto';
import { prepareLocalRoot } from '../fixture.ts';
const root = prepareLocalRoot('12-grow-hold-shrink', {
  projectId: 'live_hold_' + randomUUID().slice(0, 8),
  agents: ['lead1', 'w1', 'w2', 'w3', 'w4'], crew: true, maxAttempts: 10, observer: true,
}, '12-grow-hold-shrink/root');
console.log(JSON.stringify({ root }));
