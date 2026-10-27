import { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { Store } from '../src/storage/store.ts';
import { safePath } from '../src/policy.ts';
import { InlineProjectSchema } from '../src/types/profile.ts';
import { ManifoldError, requireThat } from '../src/errors.ts';

const repo = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
requireThat(realpathSync(process.cwd()) === repo, 'DENIED', 'Run the experiment helper from the owner repository.');
const base = safePath(repo, '.pi/manifold/experiments');
if (process.argv[2] === 'prepare') {
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const root = mkdtempSync(join(base, 'communication-'));
  const nonce = randomUUID();
  let input: any;
  try { input = JSON.parse(readFileSync(join(repo, 'examples/communication.project.json'), 'utf8')); }
  catch { throw new ManifoldError('INVALID_REQUEST', 'Invalid communication example; refusing fixture activation.'); }
  const { projectId: _exampleProject, limits: _exampleLimits, ...profile } = input;
  const projectId = 'experiment_' + nonce;
  const inline = {
    ...profile,
    projectId,
    limits: { maxActiveAttempts: 3, reservedAttempts: 1 },
    agents: [
      { id: 'human', role: 'owner', team: 'main' },
      { id: 'alpha', role: 'worker', team: 'main', parentId: 'human' },
      { id: 'beta', role: 'worker', team: 'main', parentId: 'human' },
    ],
    roles: {
      ...profile.roles,
      worker: { sendTo: [...profile.roles.worker.sendTo, { role: 'worker', scope: 'same-team' }] },
    },
    connection: { ...profile.connection, serversEnv: 'MANIFOLD_EXPERIMENT_NATS' },
  };
  InlineProjectSchema.parse(inline);
  mkdirSync(join(root, '.pi/manifold'), { recursive: true });
  writeFileSync(join(root, '.pi/manifold/project.json'), JSON.stringify(inline, null, 2));
  writeFileSync(join(root, 'run.json'), JSON.stringify({ root, nonce, projectId }));
  const store = new Store(root); store.close(); // Initialize before concurrent Pi activation.
  console.log(JSON.stringify({ root, nonce, projectId }));
} else if (process.argv[2] === 'inspect' || process.argv[2] === 'wait') {
  const root = realpathSync(safePath(base, relative(base, process.argv[3] ?? '')));
  const path = safePath(root, '.pi/manifold/state/manifold.sqlite');
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (process.argv[2] === 'wait') {
      const deadline = Date.now() + 90000;
      while (Number(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE processed_at IS NOT NULL').get()!.n) < 6) {
        requireThat(Date.now() < deadline, 'BUSY', 'Communication experiment deadline expired; inspect original sessions, never relaunch blindly.');
        await sleep(100);
      }
    }
    console.log(JSON.stringify({
      metadata: db.prepare('SELECT project,root,version FROM metadata').get(),
      messages: db.prepare('SELECT seq,id,sender,recipient,conversation,body,published_at,observed_at,processed_at FROM messages ORDER BY seq').all(),
      attempts: db.prepare('SELECT agent,session,id,ended_at FROM attempts ORDER BY started_at').all(),
      receipts: db.prepare('SELECT actor,request_id,message_id FROM operations ORDER BY rowid').all(),
    }));
  } finally { db.close(); }
} else { throw new Error('Usage: node scripts/experiment.ts prepare | inspect/wait <owned-run-root>'); }
