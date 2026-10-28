import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { TSchema } from 'typebox';
import manifold from '../src/extension.ts';
import { loadActiveConfiguration } from '../src/loader/index.ts';
import { fixture, pendingMembers, stubTransport } from './helpers.ts';

function teams(root: string): any {
  return {
    version: 1,
    templates: {
      pipeline: {
        memberSlots: [{ role: 'lead', count: 1, profile: 'p' }, { role: 'worker', count: 1, profile: 'p' }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 2, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'idle' },
      },
    },
    taskKinds: { implement: { template: 'pipeline' } },
    caps: { maxTeams: 4, maxMembersPerTeam: 2, maxActiveAssignments: 4, maxTeamsPerOwner: 2,
      maxClaimsPerAssignment: 2, meshMaxRounds: 2 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true, compose: { templates: ['pipeline'] },
        scale: { templates: ['pipeline'], scope: 'all' }, retireOwn: 'all' },
      lead: { mayAssign: true, mayDispatch: true, retireOwn: 'none' },
      worker: { mayAssign: false, mayDispatch: false, retireOwn: 'none' },
      observer: { readProjectAssignments: true },
    },
    launchProfiles: { p: { kind: 'pi', executable: 'pi', model: 'deepseek/deepseek-flash',
      cwd: root, arguments: [], timeoutMs: 30000 } },
  };
}

function org(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  f.manifest.roles = {
    owner: { sendTo: [{ role: 'lead', scope: 'same-team' }, { role: 'worker', scope: 'same-team' }] },
    lead: { sendTo: [{ role: 'owner', scope: 'same-team' }] },
    worker: { sendTo: [{ role: 'owner', scope: 'same-team' }] },
    observer: { sendTo: [{ role: 'owner', scope: 'project' }] },
  };
  f.manifest.humanFacingRole = 'owner';
  f.manifest.agents = [
    { id: 'owner1', role: 'owner', team: 'main' },
    { id: 'lead1', role: 'lead', team: 'main' },
    { id: 'worker1', role: 'worker', team: 'main' },
    { id: 'obs-1', role: 'observer', team: 'obs' },
  ];
  f.manifest.teamIds = ['main', 'obs'];
  f.setTeams(teams(f.root));
  return f;
}

function lifecycle(f: ReturnType<typeof org>) {
  const store = f.open(), owner = store.bind('owner1', 'owner-session');
  const lead = store.bind('lead1', 'lead-session');
  const worker = store.bind('worker1', 'worker-session');
  const composed = store.execute(owner, { op: 'team.compose', requestId: 'compose',
    template: 'pipeline', size: 2, reason: 'ergonomics probe', launch: false }) as any;
  const team = composed.result.team;
  pendingMembers(store, team.id);
  const created = store.execute(owner, { op: 'task.create', requestId: 'task', feature: 'f1',
    kind: 'implement', body: 'do the work' }) as any;
  const assigned = store.execute(owner, { op: 'assign', requestId: 'assign', task: created.result.id,
    team: team.id, assignee: 'lead1', goal: 'g', acceptance: 'a' }) as any;
  return { store, owner, lead, worker, team, task: created.result.task, assignment: assigned.result.assignment };
}

test('help returns a generated contract for every op and one op on demand', t => {
  const f = org(t), store = f.open(), owner = store.bind('owner1', 'owner-session');
  const all = store.execute(owner, { op: 'help' }) as any;
  assert.ok(all.ops.includes('team.compose') && all.ops.includes('assignment.close'));
  assert.ok(all.ops.length >= 30);
  const issueHelp = store.execute(owner, { op: 'help', for: 'issue.open' }) as any;
  assert.ok(issueHelp.requiredByCategory.workflow.includes('currentFlow'));
  assert.match(issueHelp.note, /category/i);
  const entry = store.execute(owner, { op: 'help', for: 'team.compose' }) as any;
  assert.deepEqual(entry.required, ['op', 'requestId', 'template', 'reason']);
  assert.equal(entry.fields.template.type, 'string');
  assert.equal(entry.example.op, 'team.compose');
  assert.equal(entry.example.template, 'declared-template');
  assert.match((store.execute(owner, { op: 'help', for: 'whoami' }) as any).note, /rooms\[\]/);
  assert.match((store.execute(owner, { op: 'help', for: 'room.read' }) as any).note, /ROOM_NOT_GRANTED/);
  assert.match((store.execute(owner, { op: 'help', for: 'org.teams' }) as any).note, /no scope field/);
  assert.match((store.execute(owner, { op: 'help', for: 'org.tasks' }) as any).note, /no scope field/);
  assert.throws(() => store.execute(owner, { op: 'help', for: 'nope' }), { code: 'INVALID_REQUEST' });
  assert.throws(() => store.execute(owner, { op: 'org.tasks', fields: ['id'] } as any),
    { code: 'INVALID_REQUEST', message: /unsupported field\(s\) fields/ });
});

test('an evidence object is stored as one canonical JSON string', t => {
  const { store, owner, lead, assignment } = lifecycle(org(t));
  const reported = store.execute(lead, { op: 'report', requestId: 'report',
    assignment: assignment.id, evidence: { result: 42 } }) as any;
  assert.equal(reported.result.op, 'report');
  const detail = store.database.get("SELECT detail FROM assignment_phases WHERE assignment=? AND phase='reported'", assignment.id) as any;
  assert.equal(detail.detail, '{"result":42}');
  store.execute(owner, { op: 'finalize', requestId: 'finalize', assignment: assignment.id, decision: 'accept' });
  const closed = store.execute(lead, { op: 'assignment.close', requestId: 'close',
    assignment: assignment.id, outcome: 'completed', evidence: { done: true } }) as any;
  assert.equal(closed.result.op, 'complete');
  assert.equal((store.database.get("SELECT detail FROM assignment_phases WHERE assignment=? AND phase='completion_sent'", assignment.id) as any).detail,
    '{"done":true}');
  // The failed outcome is the same verb and maps to fail.
  const second = store.execute(owner, { op: 'task.create', requestId: 'task-2', feature: 'f2',
    kind: 'implement', body: 'second' }) as any;
  const assignedSecond = store.execute(owner, { op: 'assign', requestId: 'assign-2', task: second.result.id,
    team: (store.execute(owner, { op: 'org.list', kind: 'teams' }) as any).items[0].id,
    assignee: 'worker1', goal: 'g', acceptance: 'a' }) as any;
  const failed = store.execute(owner, { op: 'assignment.close', requestId: 'close-failed',
    assignment: assignedSecond.result.assignment.id, outcome: 'failed', reason: 'blocked' }) as any;
  assert.equal(failed.result.op, 'fail');
  assert.equal(failed.result.assignment.state, 'failed');
  store.close();
});

test('assignment.close refuses an incomplete terminal payload', t => {
  const { store, owner, assignment } = lifecycle(org(t));
  assert.throws(() => store.execute(owner, { op: 'assignment.close', requestId: 'c1',
    assignment: assignment.id, outcome: 'completed' }), { code: 'INVALID_REQUEST', message: /requires evidence/ });
  assert.throws(() => store.execute(owner, { op: 'assignment.close', requestId: 'c2',
    assignment: assignment.id, outcome: 'failed' }), { code: 'INVALID_REQUEST', message: /requires reason/ });
  store.close();
});

test('org.list is the same paged read under one verb', t => {
  const { store, owner, lead, assignment } = lifecycle(org(t));
  const direct = store.execute(lead, { op: 'org.assignments', limit: 20 }) as any;
  const listed = store.execute(lead, { op: 'org.list', kind: 'assignments', limit: 20 }) as any;
  assert.deepEqual(listed.items, direct.items);
  assert.equal(listed.items[0].id, assignment.id);
  assert.equal(listed.items[0].nextAction, 'report');
  const teams = store.execute(owner, { op: 'org.list', kind: 'teams', limit: 20 }) as any;
  assert.equal(teams.items.length, 1);
  const ready = store.execute(owner, { op: 'org.list', kind: 'ready', limit: 20 }) as any;
  assert.ok(Array.isArray(ready.items));
  const launches = store.execute(owner, { op: 'org.list', kind: 'launches', limit: 20 }) as any;
  assert.ok(Array.isArray(launches.items));
  const phases = store.execute(lead, { op: 'org.list', kind: 'phases', assignment: assignment.id }) as any;
  assert.ok(Array.isArray(phases.items));
  assert.throws(() => store.execute(owner, { op: 'org.list', kind: 'phases' }), { code: 'INVALID_REQUEST' });
  store.close();
});

test('now combines identity, assignments, deadlines and pending mail', t => {
  const { store, owner, lead, assignment } = lifecycle(org(t));
  store.execute(owner, { op: 'send', requestId: 'mail', to: 'lead1', conversationId: 'c', body: 'look' });
  const now = store.execute(lead, { op: 'now' }) as any;
  assert.equal(now.whoami.agent, 'lead1');
  assert.ok(now.pending >= 1, 'the assignment notice and the direct message are pending');
  assert.ok(Array.isArray(now.pendingMessages));
  assert.ok(now.pendingMessages.some((message: any) => message.sender === 'owner1' && message.conversationId === 'c'));
  assert.equal(now.assignments[0].id, assignment.id);
  assert.equal(now.assignments[0].nextAction, 'report');
  store.close();
});

test('fields projects list items without changing storage', t => {
  const { store, owner, worker, assignment: _assignment } = lifecycle(org(t));
  store.execute(owner, { op: 'send', requestId: 'mail', to: 'worker1', conversationId: 'c', body: 'look' });
  const inbox = store.execute(worker, { op: 'inbox', fields: ['id', 'sender'] }) as any;
  assert.deepEqual(Object.keys(inbox.items[0]).sort(), ['id', 'sender']);
  const full = store.execute(worker, { op: 'inbox' }) as any;
  assert.ok('body' in full.items[0]);
  store.close();
});

test('diagnose is read-only and works without activation', t => {
  const f = org(t);
  const store = f.open(), owner = store.bind('owner1', 'owner-session');
  const report = store.execute(owner, { op: 'diagnose' }) as any;
  assert.equal(report.root, f.root);
  assert.ok(report.config.policyDigest);
  assert.equal(report.database.present, true);
  assert.equal(report.session, null);
  store.close();
});

test('the missing-config error names the init command', () => {
  const root = mkdtempSync(join(tmpdir(), 'manifold-missing-'));
  try {
    assert.throws(() => loadActiveConfiguration(root), /run \/manifold init/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the single manifold command runs init without a registration for it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'manifold-init-verb-'));
  const notices: string[] = [];
  const registered = new Map<string, { handler: (args: string, ctx: ExtensionContext) => unknown }>();
  let tool: ToolDefinition<TSchema, unknown> | undefined;
  const api = {
    registerFlag: () => {}, getFlag: () => undefined,
    registerTool: (definition: ToolDefinition<TSchema, unknown>) => { tool = definition; },
    registerCommand: (name: string, command: any) => { registered.set(name, command); },
    on: () => () => {}, sendMessage: () => {}, sendUserMessage: () => {},
  };
  manifold(api as unknown as ExtensionAPI, { connect: stubTransport });
  assert.deepEqual([...registered.keys()], ['manifold']);
  assert.ok(tool);
  const ctx = {
    cwd: root, mode: 'rpc', isIdle: () => true, isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => 'init-test' },
    ui: { setStatus: () => {}, notify: (text: string) => { notices.push(text); },
      theme: { fg: (_color: string, text: string) => text }, onTerminalInput: () => () => {} },
  } as unknown as ExtensionContext;
  // Static help and read-only diagnosis work before any activation.
  const help = await tool!.execute('help', { op: 'help', for: 'send' }, undefined, undefined, ctx as never) as any;
  assert.equal(help.details.op, 'send');
  const diagnosis = await tool!.execute('diagnose', { op: 'diagnose' }, undefined, undefined, ctx as never) as any;
  assert.equal(diagnosis.details.root, root);
  await registered.get('manifold')!.handler('init owner owner', ctx);
  assert.ok(existsSync(join(root, '.pi/manifold/config.json')));
  assert.ok(readFileSync(join(root, '.pi/manifold/README.md'), 'utf8').includes('/manifold activate'));
  assert.match(notices.at(-1)!, /Created/);
  rmSync(root, { recursive: true, force: true });
});

test('peers exposes directional send/receive aliases', t => {
  const f = org(t), store = f.open(), owner = store.bind('owner1', 'owner-session');
  const peers = store.execute(owner, { op: 'peers', limit: 20 }) as any;
  const worker = peers.items.find((peer: any) => peer.id === 'worker1');
  assert.equal(worker.canSendTo, worker.canSend);
  assert.equal(worker.canReceiveFrom, worker.canReceive);
  assert.equal(typeof worker.canSendTo, 'boolean');
  store.close();
});

test('observers get a redacted project assignment view', t => {
  const { store, worker, assignment } = lifecycle(org(t));
  const observer = store.bind('obs-1', 'obs-session');
  assert.deepEqual((store.execute(observer, { op: 'org.assignments' }) as any).items, []);
  assert.throws(() => store.execute(worker, { op: 'org.assignments', scope: 'project' }),
    { code: 'DENIED', message: /readProjectAssignments/ });
  const project = store.execute(observer, { op: 'org.assignments', scope: 'project' }) as any;
  const item = project.items.find((candidate: any) => candidate.id === assignment.id);
  assert.ok(item);
  assert.equal(item.assignee, 'lead1');
  assert.equal(item.team, assignment.team);
  for (const key of ['goal', 'acceptance', 'exclusions', 'claims', 'featureRevision', 'evidence'])
    assert.equal(key in item, false, key + ' must be redacted');
  const listed = store.execute(observer, { op: 'org.list', kind: 'assignments', scope: 'project' }) as any;
  assert.ok(listed.items.some((candidate: any) => candidate.id === assignment.id));
  const now = store.execute(observer, { op: 'now' }) as any;
  assert.ok(now.assignments.some((candidate: any) => candidate.id === assignment.id));
  store.close();
});
