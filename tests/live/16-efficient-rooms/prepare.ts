import { randomUUID } from 'node:crypto';
import { prepareLocalRoot } from '../fixture.ts';
const root = prepareLocalRoot('16-efficient-rooms', {
  projectId: 'live_rooms_' + randomUUID().slice(0, 8),
  agents: ['lead1', 'w1'], crew: true, maxAttempts: 10,
}, '16-efficient-rooms/root');
console.log(JSON.stringify({ root }));
