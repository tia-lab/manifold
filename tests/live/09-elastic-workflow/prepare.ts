import { randomUUID } from 'node:crypto';
import { prepareLocalRoot } from '../fixture.ts';

const root = prepareLocalRoot('09-elastic-workflow', {
  projectId: 'live_elastic_' + randomUUID().slice(0, 8),
  agents: ['lead', 'w1', 'w2', 'w3', 'w4', 'w5', 'w6', 'w7', 'w8'],
  observer: true, teams: true, crew: true, maxAttempts: 12,
});
console.log(JSON.stringify({ root }));
