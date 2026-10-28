import { randomUUID } from 'node:crypto';
import { prepareLocalRoot } from '../fixture.ts';

const root = prepareLocalRoot('01-broker-refusal', {
  projectId: 'live_broker_refusal_' + randomUUID().slice(0, 8), teams: false,
});
console.log(JSON.stringify({ root }));
