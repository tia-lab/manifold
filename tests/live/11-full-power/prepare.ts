import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertFresh, liveRoot } from '../fixture.ts';
import { loadActiveConfiguration } from '../../../src/loader/index.ts';

const here = import.meta.dirname;
const REPO = join(here, '../../..');
const root = liveRoot('11-full-power/root');
assertFresh(root);
const repo = join(root, 'repo');
const issues = join(root, 'issues');
const evidence = join(root, 'evidence');
for (const dir of [join(root, '.pi/manifold'), join(root, '.pi/extensions'), join(root, '.pi/skills'),
  join(root, '.pi/manifold/sessions'), repo, join(repo, 'src'), join(repo, 'test'), issues, evidence]) mkdirSync(dir, { recursive: true });

// Pi must load the real extension and skills from this disposable root, exactly as the
// existing live fixtures do. Without the shim, --manifold-agent/--manifold-root are unknown.
const shim = join(root, '.pi/extensions/manifold.ts');
writeFileSync(shim, 'export { default } from ' + JSON.stringify(relative(dirname(shim), join(REPO, 'src/extension.ts'))) + ';\n');
for (const skill of ['manifold', 'manifold-organizer', 'manifold-issue']) {
  const link = join(root, '.pi/skills', skill);
  rmSync(link, { recursive: true, force: true });
  symlinkSync(join(REPO, 'skills', skill), link, 'dir');
}
const write = (path: string, text: string) => writeFileSync(join(root, path), text, { mode: 0o600 });

const agents = [
  { id: 'lead', role: 'lead', team: 'pm' },
  { id: 'pm-1', role: 'pm', team: 'pm' }, { id: 'pm-2', role: 'pm', team: 'pm' },
  { id: 'arch-a', role: 'architect', team: 'eng' }, { id: 'eng-1', role: 'engineer', team: 'eng' },
  { id: 'eng-2', role: 'engineer', team: 'eng' }, { id: 'rev-a', role: 'reviewer', team: 'eng' },
  { id: 'arch-b', role: 'architect', team: 'eng' }, { id: 'eng-3', role: 'engineer', team: 'eng' },
  { id: 'eng-4', role: 'engineer', team: 'eng' }, { id: 'eng-5', role: 'engineer', team: 'eng' },
  { id: 'eng-6', role: 'engineer', team: 'eng' }, { id: 'eng-7', role: 'engineer', team: 'eng' },
  { id: 'eng-8', role: 'engineer', team: 'eng' },
  { id: 'rev-b', role: 'reviewer', team: 'eng' },
  { id: 'obs-1', role: 'observer', team: 'obs' }, { id: 'obs-2', role: 'observer', team: 'obs' },
  { id: 'obs-3', role: 'observer', team: 'obs' }, { id: 'obs-4', role: 'observer', team: 'obs' },
];
for (const agent of agents) mkdirSync(join(root, '.pi/manifold/sessions', agent.id), { recursive: true });

const send = (roles: string[]) => roles.map(role => ({ role, scope: 'project' as const }));
const project = {
  format: 1,
  projectId: 'live_full_power_' + randomUUID().slice(0, 8),
  humanFacingRole: 'lead',
  roles: {
    lead: { sendTo: send(['pm', 'observer', 'architect', 'engineer', 'reviewer']) },
    pm: { sendTo: send(['lead', 'architect', 'engineer', 'reviewer', 'observer']) },
    observer: { sendTo: send(['lead', 'pm']) },
    architect: { sendTo: send(['pm', 'lead', 'engineer', 'reviewer']) },
    engineer: { sendTo: send(['pm', 'lead', 'architect', 'reviewer']) },
    reviewer: { sendTo: send(['pm', 'lead', 'architect', 'engineer']) },
  },
  teamIds: ['pm', 'eng', 'obs'],
  agents,
  connection: { serversEnv: 'MANIFOLD_NATS_SERVERS', auth: { mode: 'none' } },
  limits: { maxActiveAttempts: 20, reservedAttempts: 1, maxStoredMessages: 200000 },
  issue: { active: true, path: issues, categories: ['bug', 'ergonomics', 'docs', 'workflow', 'feature'] },
  teams: {
    templates: {
      pm: {
        memberSlots: [{ role: 'lead', count: 1 }, { role: 'pm', count: 2, profile: 'pm' }],
        topology: { mode: 'hub', convergerRole: 'lead' },
        bounds: { minMembers: 3, maxMembers: 3, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['workstream', 'verification'],
        retirePolicy: { mode: 'owner' },
      },
      'eng-elastic': {
        room: 'optional',
        memberSlots: [
          { role: 'pm', count: 1, profile: 'pm' },
          { role: 'architect', count: 1, profile: 'architect' },
          { role: 'engineer', count: 1, maxCount: 3, profile: 'engineer' },
          { role: 'reviewer', count: 1, profile: 'reviewer' },
        ],
        topology: { mode: 'hub', convergerRole: 'pm' },
        bounds: { minMembers: 4, maxMembers: 6, maxConcurrentAssignments: 3 },
        acceptedTaskKinds: ['fix', 'task', 'design', 'review'],
        retirePolicy: { mode: 'idle' },
      },
      observer: {
        memberSlots: [{ role: 'lead', count: 1 }, { role: 'observer', count: 4, profile: 'observer' }],
        topology: { mode: 'hub', convergerRole: 'lead' },
        bounds: { minMembers: 5, maxMembers: 5, maxConcurrentAssignments: 1 },
        acceptedTaskKinds: ['observation'],
        retirePolicy: { mode: 'idle' },
      },
    },
    taskKinds: {
      workstream: { template: 'pm' }, verification: { template: 'pm' },
      fix: { template: 'eng-elastic' }, task: { template: 'eng-elastic' },
      design: { template: 'eng-elastic' }, review: { template: 'eng-elastic' },
      observation: { template: 'observer' },
    },
    caps: {
      maxTeams: 8, maxMembersPerTeam: 6, maxActiveAssignments: 16,
      maxTeamsPerOwner: 2, maxClaimsPerAssignment: 4, meshMaxRounds: 3,
    },
    permissions: {
      lead: { mayAssign: true, mayDispatch: true, compose: { templates: ['pm', 'observer'] },
        scale: { templates: ['pm', 'observer', 'eng-elastic'], scope: 'all' }, retireOwn: 'all' },
      pm: { mayAssign: true, mayDispatch: true, compose: { templates: ['eng-elastic'] },
        scale: { templates: ['eng-elastic'], scope: 'own' }, retireOwn: 'own', readProjectAssignments: true },
      observer: { readProjectAssignments: true }, architect: {}, engineer: {}, reviewer: {},
    },
    launchProfiles: {
      pm: { kind: 'pi', executable: '/home/tia/.bun/bin/pi', model: 'deepseek/deepseek-flash',
        cwd: '.', arguments: ['--thinking', 'high'], timeoutMs: 120000 },
      observer: { kind: 'pi', executable: '/home/tia/.bun/bin/pi', model: 'deepseek/deepseek-flash',
        cwd: '.', arguments: ['--thinking', 'high'], timeoutMs: 120000 },
      architect: { kind: 'pi', executable: '/home/tia/.bun/bin/pi', model: 'deepseek/deepseek-flash',
        cwd: '.', arguments: ['--thinking', 'low'], timeoutMs: 120000 },
      engineer: { kind: 'pi', executable: '/home/tia/.bun/bin/pi', model: 'deepseek/deepseek-flash',
        cwd: '.', arguments: ['--thinking', 'low'], timeoutMs: 120000 },
      reviewer: { kind: 'pi', executable: '/home/tia/.bun/bin/pi', model: 'deepseek/deepseek-flash',
        cwd: '.', arguments: ['--thinking', 'low'], timeoutMs: 120000 },
    },
  },
};
write('.pi/manifold/config.json', JSON.stringify(project, null, 2) + '\n');

write('repo/package.json', JSON.stringify({
  name: 'full-power-queue', private: true, type: 'module',
  scripts: { test: 'node --test test/queue.test.js test/api.test.js', build: 'node --check src/queue.js && node --check src/server.js && node --check src/cli.js' },
}, null, 2) + '\n');
write('repo/CONTRACT.md', [
  '# Job queue contract', '',
  'Implement the smallest complete durable job queue.', '',
  '- JobQueue(file): load JSON state if present.',
  '- enqueue(payload): return { id, payload, attempts: 0, availableAt: now }; persist.',
  '- dequeue(visibilityMs): return the first available job and set inFlightUntil; null when none.',
  '- ack(id): remove the job and persist; return true/false.',
  '- fail(id): increment attempts, set availableAt = now + 50 * 2^(attempts-1), clear flight, persist.',
  '- get(id): job or null.',
  '- HTTP: POST /jobs -> 201 {id}; GET /jobs/:id -> 200 job or 404; POST /jobs/:id/ack -> 204 or 404.',
  '', 'Acceptance: npm test and npm run build from this directory.', '',
].join('\n'));
write('repo/src/queue.js', [
  'export class JobQueue {', '  constructor(file) { this.file = file; }',
  '  enqueue() { throw new Error("TODO enqueue"); }', '  dequeue() { throw new Error("TODO dequeue"); }',
  '  ack() { throw new Error("TODO ack"); }', '  fail() { throw new Error("TODO fail"); }',
  '  get() { throw new Error("TODO get"); }', '}', '',
].join('\n'));
write('repo/src/server.js', 'export function createServer() { throw new Error("TODO createServer"); }\n');
write('repo/src/cli.js', 'throw new Error("TODO cli");\n');
write('repo/test/queue.test.js', [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'import { mkdtempSync, rmSync } from "node:fs";',
  'import { tmpdir } from "node:os";',
  'import { join } from "node:path";',
  'import { JobQueue } from "../src/queue.js";',
  '',
  'const fresh = () => { const dir = mkdtempSync(join(tmpdir(), "fp-queue-")); return { dir, file: join(dir, "queue.json") }; };',
  '',
  'test("enqueue, dequeue and ack", (t) => {',
  '  const f = fresh(); t.after(() => rmSync(f.dir, { recursive: true, force: true }));',
  '  const q = new JobQueue(f.file);',
  '  const job = q.enqueue({ n: 1 });',
  '  assert.equal(typeof job.id, "string");',
  '  const got = q.dequeue(1000);',
  '  assert.equal(got.id, job.id);',
  '  assert.equal(q.get(job.id).id, job.id);',
  '  q.ack(job.id);',
  '  assert.equal(q.get(job.id), null);',
  '  assert.equal(q.dequeue(1000), null);',
  '});',
  '',
  'test("visibility timeout requeues an unacked job", async (t) => {',
  '  const f = fresh(); t.after(() => rmSync(f.dir, { recursive: true, force: true }));',
  '  const q = new JobQueue(f.file); const job = q.enqueue({ n: 2 });',
  '  assert.equal(q.dequeue(20).id, job.id);',
  '  await new Promise(resolve => setTimeout(resolve, 60));',
  '  assert.equal(q.dequeue(1000).id, job.id);',
  '});',
  '',
  'test("fail increments attempts and persists", (t) => {',
  '  const f = fresh(); t.after(() => rmSync(f.dir, { recursive: true, force: true }));',
  '  const q = new JobQueue(f.file); const job = q.enqueue({ n: 3 });',
  '  q.dequeue(1000); q.fail(job.id);',
  '  const reloaded = new JobQueue(f.file);',
  '  const row = reloaded.get(job.id);',
  '  assert.equal(row.attempts, 1);',
  '  assert.ok(row.availableAt > Date.now());',
  '});',
  '',
].join('\n'));
write('repo/test/api.test.js', [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'import { mkdtempSync, rmSync } from "node:fs";',
  'import { tmpdir } from "node:os";',
  'import { join } from "node:path";',
  'import { JobQueue } from "../src/queue.js";',
  'import { createServer } from "../src/server.js";',
  '',
  'test("http enqueue, get and ack", async (t) => {',
  '  const dir = mkdtempSync(join(tmpdir(), "fp-api-"));',
  '  const queue = new JobQueue(join(dir, "queue.json"));',
  '  const server = createServer(queue);',
  '  await new Promise(resolve => server.listen(0, resolve));',
  '  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });',
  '  const base = "http://127.0.0.1:" + server.address().port;',
  '  const created = await fetch(base + "/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ x: 1 }) });',
  '  assert.equal(created.status, 201);',
  '  const { id } = await created.json();',
  '  const got = await fetch(base + "/jobs/" + id);',
  '  assert.equal(got.status, 200);',
  '  assert.equal((await got.json()).id, id);',
  '  assert.equal((await fetch(base + "/jobs/" + id + "/ack", { method: "POST" })).status, 204);',
  '  assert.equal((await fetch(base + "/jobs/" + id)).status, 404);',
  '});',
  '',
].join('\n'));

const link = join(here, 'root');
rmSync(link, { recursive: true, force: true });
mkdirSync(dirname(link), { recursive: true });
symlinkSync(root, link, 'dir');
const loaded = loadActiveConfiguration(root);
console.log(JSON.stringify({ root, link, repo, issues, projectId: loaded.manifest.projectId,
  agents: loaded.manifest.agents.length, issue: loaded.manifest.issue, teams: Object.keys(loaded.teams?.templates ?? {}) }));
