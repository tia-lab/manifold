import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { planPolicyRebind, rebindPolicyTo } from '../src/storage/database.ts';
import { loadActiveConfiguration } from '../src/loader/index.ts';
import { OrgMutationEnvelopeSchema } from '../src/types/protocol.ts';
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { TSchema } from 'typebox';
import manifold from '../src/extension.ts';
import { fixture, stubTransport, endAttempt } from './helpers.ts';

const statePath = (root: string) => join(root, '.pi/manifold/state/manifold.sqlite');
function mutate(root: string, sql: string, ...args: Array<string | number>): void {
  const database = new DatabaseSync(statePath(root));
  try { database.prepare(sql).run(...args); } finally { database.close(); }
}
function rows(root: string, sql: string, ...args: Array<string | number>): Array<Record<string, unknown>> {
  const database = new DatabaseSync(statePath(root), { readOnly: true });
  try { return database.prepare(sql).all(...args) as Array<Record<string, unknown>>; } finally { database.close(); }
}
const policyOf = (root: string) => String(rows(root, 'SELECT policy FROM metadata WHERE singleton=1')[0].policy);
const rebind = (root: string, reason: string) => rebindPolicyTo(root, loadActiveConfiguration(root), reason);
function auditRows(root: string): Array<Record<string, unknown>> {
  const database = new DatabaseSync(statePath(root), { readOnly: true });
  try {
    const exists = database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='policy_rebinds'").get();
    return exists ? database.prepare('SELECT * FROM policy_rebinds').all() as Array<Record<string, unknown>> : [];
  } finally { database.close(); }
}
function addAgent(f: ReturnType<typeof fixture>): void {
  f.manifest.agents.push({ id: 'added', role: 'worker', team: 'main' });
  f.save();
}
function instance() {
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => unknown }>();
  const api = {
    registerFlag: () => {}, getFlag: () => undefined,
    registerTool: (_definition: ToolDefinition<TSchema, unknown>) => {},
    registerCommand: (name: string, command: { handler: (args: string, ctx: ExtensionContext) => unknown }) => {
      commands.set(name, command);
    },
    on: () => () => {},
    sendMessage: () => {}, sendUserMessage: () => {},
  };
  manifold(api as unknown as ExtensionAPI, { connect: stubTransport });
  return { command: (name: string, args: string, ctx: ExtensionContext) => commands.get(name)!.handler(args, ctx) };
}
function context(root: string, notices: string[] = []): ExtensionContext {
  const fake = {
    cwd: root, mode: 'rpc', isIdle: () => true, isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => 'command-test' },
    ui: { setStatus: () => {}, theme: { fg: (_color: string, text: string) => text },
      notify: (text: string) => { notices.push(text); }, onTerminalInput: () => () => {} },
  };
  return fake as unknown as ExtensionContext;
}

function teamsBlueprint() {
  return {
    version: 1,
    templates: {
      pipeline: {
        memberSlots: [{ role: 'lead', count: 1 }, { role: 'worker', count: 1 }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 2, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'owner' },
      },
    },
    taskKinds: { implement: { template: 'pipeline' } },
    caps: { maxTeams: 4, maxMembersPerTeam: 2, maxActiveAssignments: 4, maxClaimsPerAssignment: 4, meshMaxRounds: 2 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true, compose: { templates: ['pipeline'] }, scale: { templates: ['pipeline'], scope: 'all' }, retireOwn: 'all' },
      lead: { mayAssign: false, mayDispatch: false, retireOwn: 'none' },
    },
  };
}
function orgFixture(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  f.manifest.roles.lead = { sendTo: [{ role: 'owner', scope: 'project' }] };
  f.manifest.agents.push(
    { id: 'lead1', role: 'lead', team: 'main' },
    { id: 'worker1', role: 'worker', team: 'main' },
  );
  f.setTeams(teamsBlueprint());
  return f;
}

test('a rebind on an unrecorded role adopts it and says so in the audit', t => {
  const f = fixture(t);
  const store = f.open();
  store.database.run("UPDATE metadata SET human_role='' WHERE singleton=1");
  store.close();
  addAgent(f);
  const result = rebind(f.root, 'adopt on first rebind');
  assert.equal(result.changed, true);
  assert.equal(String(rows(f.root, 'SELECT human_role FROM metadata WHERE singleton=1')[0].human_role),
    f.manifest.humanFacingRole);
  const audit = auditRows(f.root).at(-1) as { reason: string };
  assert.match(String(audit.reason), /\[adopted human-facing role /);
});

test('rebind succeeds, preserves history, audits once and then is already-current', t => {
  const f = fixture(t), store = f.open(), sender = store.bind('human', 'sender');
  store.execute(sender, { op: 'send', requestId: 'keep', to: 'worker', conversationId: 'c', body: 'KEEP_ME' });
  store.release(sender); store.close();
  addAgent(f);
  const result = rebind(f.root, 'add agent');
  assert.equal(result.changed, true);
  assert.equal(result.replay, false);
  assert.equal(policyOf(f.root), loadActiveConfiguration(f.root).policyDigest);
  assert.equal(auditRows(f.root).length, 1);

  const reopened = f.open(), receiver = reopened.bind('worker', 'reader');
  const inbox = reopened.execute(receiver, { op: 'inbox' });
  assert.match(JSON.stringify(inbox), /KEEP_ME/);
  reopened.release(receiver); reopened.close();

  const again = rebind(f.root, 'add agent');
  assert.equal(again.changed, false);
  assert.equal(again.replay, false);
  assert.equal(auditRows(f.root).length, 1);
});

test('rebind loads and applies an inline config.json target', t => {
  const f = fixture(t), store = f.open(), binding = store.bind('human', 'inline');
  store.release(binding); store.close();
  const old = policyOf(f.root);
  f.limits.maxActiveAttempts = 9;
  f.save();
  const result = rebind(f.root, 'inline profile');
  assert.equal(result.changed, true);
  assert.equal(result.fromPolicy, old);
  assert.equal(result.toPolicy, old);
  assert.equal(policyOf(f.root), result.toPolicy);
  assert.equal(String(rows(f.root, 'SELECT limits FROM metadata')[0].limits), loadActiveConfiguration(f.root).limitsDigest);
  assert.equal(auditRows(f.root).length, 1);
});

test('rebind with an idle live attempt advances generation and keeps messaging alive', t => {
  const f = fixture(t), store = f.open(), live = store.bind('human', 'live');
  const old = policyOf(f.root);
  addAgent(f);
  const target = loadActiveConfiguration(f.root);
  const plan = planPolicyRebind(f.root, target);
  assert.equal(plan.ok, true);
  assert.equal(plan.blockers.length, 0);
  assert.equal(plan.liveAttempts, 1);
  assert.equal(plan.fromGeneration, 1);
  assert.equal(plan.toGeneration, 2);
  const invalidPlan = planPolicyRebind(f.root, { ...target, policyDigest: '0'.repeat(64) });
  assert.equal(invalidPlan.ok, false);
  assert.equal(invalidPlan.blockers[0].code, 'INVALID_REQUEST');
  // Planning is read-only: metadata and audit are unchanged.
  assert.equal(policyOf(f.root), old);
  assert.equal(auditRows(f.root).length, 0);

  const result = rebind(f.root, 'idle live generation');
  assert.equal(result.changed, true);
  assert.equal(Number(rows(f.root, 'SELECT policy_generation FROM metadata WHERE singleton=1')[0].policy_generation), 2);
  assert.equal(Number(rows(f.root, 'SELECT policy_generation FROM attempts WHERE ended_at IS NULL')[0].policy_generation), 1);
  const audit = auditRows(f.root).at(-1)!;
  assert.equal(Number(audit.from_generation), 1);
  assert.equal(Number(audit.to_generation), 2);
  assert.equal(Number(audit.live_attempts), 1);
  // The old session keeps the pinned generation for messaging and reads.
  const sent = store.execute(live, { op: 'send', requestId: 'after-rebind', to: 'worker', conversationId: 'c', body: 'alive' });
  assert.equal((sent as { ok: boolean }).ok, true);
  assert.equal((store.execute(live, { op: 'status' }) as { ok: boolean }).ok, true);
  // R2 additive (.dev/phase0-arch.md §2.4): adding one agent changes nothing an existing
  // session relies on, so the classifier fences only the added id and this session KEEPS
  // authority — the fence no longer refuses it. The fixture has no teams blueprint, so the
  // org layer refuses the mutation instead: only the fence decision changed.
  assert.throws(() => store.execute(live, {
    op: 'task.create', requestId: 'stale-authority', feature: 'f', kind: 'implement', body: 'work',
  }), { code: 'DENIED', message: /No owner blueprint/ });
  store.release(live); store.close();

  // A new binding starts on the new generation.
  const reopened = f.open(), fresh = reopened.bind('human', 'fresh');
  assert.equal(Number(rows(f.root, 'SELECT policy_generation FROM attempts WHERE id=?', fresh.attemptId)[0].policy_generation), 2);
  reopened.release(fresh); reopened.close();

  // Sibling assertion added for Pillar 2 slice 2b: the R2 narrowing above must not be read as
  // "a rebind no longer revokes authority". A limits change is R1, which fences every live
  // attempt, so the very same operation is refused again.
  const limits = f.open(), fenced = limits.bind('human', 'fenced');
  f.limits.maxActiveAttempts = 9;
  f.save();
  rebind(f.root, 'limits change fences everyone');
  assert.throws(() => limits.execute(fenced, {
    op: 'task.create', requestId: 'stale-authority-r1', feature: 'f', kind: 'implement', body: 'work',
  }), { code: 'STALE_POLICY', message: /Project limits changed \(R1\)/ });
  limits.release(fenced); limits.close();
});

test('rebind refuses an active assignment', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.compose', requestId: 'team', template: 'pipeline',
    size: 2, reason: 'probe', launch: false,
  })).result.team!;
  const task = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'task.create', requestId: 'task', feature: 'f', kind: 'implement', body: 'work',
  })).result.task!;
  store.bind('lead1', 'lead-live');
  store.execute(owner, { op: 'assign', requestId: 'assign', task: task.id, team: team.id, goal: 'work', acceptance: 'evidence' });
  const old = policyOf(f.root);
  // The worker session stops while its assignment stays open: the rebind must refuse for
  // the assignment, not for a live attempt.
  endAttempt(store, 'lead1');
  store.release(owner); store.close();
  addAgent(f);
  const plan = planPolicyRebind(f.root, loadActiveConfiguration(f.root));
  assert.equal(plan.ok, false);
  assert.equal(plan.activeAssignments, 1);
  assert.equal(plan.blockers[0].code, 'CONFLICT');
  assert.throws(() => rebind(f.root, 'must refuse'), { code: 'CONFLICT' });
  assert.equal(policyOf(f.root), old);
});

test('rebind refuses project and canonical-root changes', t => {
  const project = fixture(t), pstore = project.open(), pb = pstore.bind('human', 'p');
  pstore.release(pb); pstore.close();
  mutate(project.root, 'UPDATE metadata SET project=?', 'foreign');
  assert.throws(() => rebind(project.root, 'foreign project'), { code: 'STORAGE_UNAVAILABLE' });

  const root = fixture(t), rstore = root.open(), rb = rstore.bind('human', 'r');
  rstore.release(rb); rstore.close();
  mutate(root.root, 'UPDATE metadata SET root=?', '/tmp/foreign-manifold-root');
  assert.throws(() => rebind(root.root, 'foreign root'), { code: 'STORAGE_UNAVAILABLE' });
});

test('the operator command rebinds without creating a Store or binding', async t => {
  const f = fixture(t), store = f.open(), binding = store.bind('human', 'command');
  store.release(binding); store.close();
  addAgent(f);
  const notices: string[] = [], app = instance();
  await app.command('manifold', 'rebind ' + JSON.stringify({ reason: 'command probe' }), context(f.root, notices));
  assert.equal(policyOf(f.root), loadActiveConfiguration(f.root).policyDigest);
  assert.equal(auditRows(f.root).length, 1);
  assert.match(notices.at(-1)!, /policy rebound/);
  const check = new DatabaseSync(statePath(f.root), { readOnly: true });
  try { assert.equal(Number(check.prepare('SELECT COUNT(*) AS n FROM attempts WHERE ended_at IS NULL').get()!.n), 0); }
  finally { check.close(); }
});

test('rebind refuses retained blocked task work when no dispatcher remains', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.compose', requestId: 'team', template: 'pipeline',
    size: 2, reason: 'probe', launch: false,
  })).result.team!;
  const failedTask = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'task.create', requestId: 'failed-task', feature: 'f', kind: 'implement', body: 'work',
  })).result.task!;
  store.bind('lead1', 'lead-live');
  const assignment = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'assign', requestId: 'assign', task: failedTask.id, team: team.id, goal: 'work', acceptance: 'evidence',
  })).result.assignment!;
  store.execute(owner, { op: 'fail', requestId: 'fail', assignment: assignment.id, reason: 'terminal' });
  const blocked = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'task.create', requestId: 'blocked-task', feature: 'f2', kind: 'implement',
    deps: [failedTask.id], body: 'blocked work',
  })).result.task!;
  assert.equal(blocked.state, 'pending');
  const old = policyOf(f.root);
  endAttempt(store, 'lead1');
  store.release(owner); store.close();
  const human = f.manifest.agents.find(agent => agent.id === 'human')!;
  human.role = 'worker';
  f.save();
  assert.throws(() => rebind(f.root, 'no dispatcher'), { code: 'CONFLICT' });
  assert.equal(policyOf(f.root), old);
});

test('rebind audit is append-only and retained', t => {
  const f = fixture(t), store = f.open(), binding = store.bind('human', 'sender');
  store.release(binding); store.close();
  addAgent(f);
  rebind(f.root, 'audit probe');
  assert.throws(() => mutate(f.root, "UPDATE policy_rebinds SET reason='changed'"), /immutable policy rebind audit/);
  assert.throws(() => mutate(f.root, 'DELETE FROM policy_rebinds'), /retained policy rebind audit/);
  assert.equal(rows(f.root, 'SELECT * FROM policy_rebinds').length, 1);
});

test('rebind is not blocked by a pending reserved control assignment notice', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.compose', requestId: 'team', template: 'pipeline',
    size: 2, reason: 'probe', launch: false,
  })).result.team!;
  const task = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'task.create', requestId: 'task', feature: 'f', kind: 'implement', body: 'work',
  })).result.task!;
  store.bind('lead1', 'lead-live');
  const assignment = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'assign', requestId: 'assign', task: task.id, team: team.id, goal: 'work', acceptance: 'evidence',
  })).result.assignment!;
  // Closing work whose session died leaves the assignment notice unread forever.
  store.execute(owner, { op: 'fail', requestId: 'cancelled', assignment: assignment.id,
    outcome: 'cancelled', reason: 'worker session ended; artifacts preserved' });
  endAttempt(store, 'lead1');
  store.release(owner); store.close();
  const control = () => Number(rows(f.root,
    "SELECT COUNT(*) AS n FROM messages WHERE processed_at IS NULL AND sender='control'")[0].n);
  assert.equal(control(), 1);
  addAgent(f);
  assert.equal(rebind(f.root, 'control notices are not peer parties').changed, true);
  assert.equal(control(), 1);
  assert.equal(policyOf(f.root), loadActiveConfiguration(f.root).policyDigest);
});

test('rebind still refuses unprocessed peer mail addressed to a removed agent', t => {
  const f = orgFixture(t);
  f.manifest.agents.push({ id: 'extra', role: 'worker', team: 'main' });
  f.save();
  const store = f.open(), owner = store.bind('human', 'sender');
  store.execute(owner, { op: 'send', requestId: 'peer', to: 'extra', conversationId: 'c', body: 'PENDING_PEER' });
  const old = policyOf(f.root);
  store.release(owner); store.close();
  f.manifest.agents = f.manifest.agents.filter(agent => agent.id !== 'extra');
  f.save();
  assert.throws(() => rebind(f.root, 'removed mail recipient'),
    (error: any) => error.code === 'CONFLICT' && /removed agent extra/.test(error.message));
  assert.equal(policyOf(f.root), old);
});

test('a rebind cannot undeclare an active team creator', t => {
  const f = orgFixture(t), store = f.open(), owner = store.bind('human', 'owner');
  const team = OrgMutationEnvelopeSchema.parse(store.execute(owner, {
    op: 'team.compose', requestId: 'team', template: 'pipeline', size: 2, reason: 'probe', launch: false,
  })).result.team!;
  assert.ok(team.id);
  store.release(owner); store.close();
  // Keep one owner channel, but replace the identity that created the team.
  f.manifest.agents = f.manifest.agents
    .filter(agent => agent.id !== 'human')
    .map(agent => agent.parentId === 'human' ? { ...agent, parentId: undefined } : agent);
  f.manifest.agents.push({ id: 'human2', role: 'owner', team: 'main' });
  f.save();
  assert.throws(() => rebind(f.root, 'must refuse'), { code: 'CONFLICT', message: /undeclared creator/ });
});
