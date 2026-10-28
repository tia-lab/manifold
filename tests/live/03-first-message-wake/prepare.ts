import { randomUUID } from 'node:crypto';
import { prepareLocalRoot } from '../fixture.ts';

const root = prepareLocalRoot('03-first-message-wake', {
  projectId: 'live_first_message_' + randomUUID().slice(0, 8),
  agents: ['lead', 'worker1'], observer: true, teams: true,
});
console.log(JSON.stringify({ root }));
