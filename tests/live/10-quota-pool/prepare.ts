import { randomUUID } from 'node:crypto';
import { prepareLocalRoot } from '../fixture.ts';

// 10a: a delegate PM composes to its per-owner quota (2) with its own team-lead role.
const quota = prepareLocalRoot('10-quota', {
  projectId: 'live_quota_' + randomUUID().slice(0, 8),
  agents: ['w1', 'w2', 'w3', 'w4', 'w5', 'w6'],
  crew: true, pm: true, delegateLead: true, perOwnerQuota: 2, maxAttempts: 12, observer: true,
}, '10-quota-pool/root');
// 10b: launching new agents stops at the 3-seat ceiling (lead composes, workers launch).
const ceiling = prepareLocalRoot('10-ceiling', {
  projectId: 'live_ceiling_' + randomUUID().slice(0, 8),
  agents: ['lead1', 'w1', 'w2', 'w3', 'w4', 'w5', 'w6'],
  crew: true, maxAttempts: 3, reservedAttempts: 0,
}, '10-quota-pool/root-ceiling');
console.log(JSON.stringify({ quota, ceiling }));
