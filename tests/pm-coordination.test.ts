import { liveMembers } from './helpers.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/storage/store.ts';
import { loadActiveConfiguration } from '../src/loader/index.ts';
import { resolveTemplate } from '../src/teams-blueprint.ts';
import { OrgMutationEnvelopeSchema, AssignmentPageSchema } from '../src/types/protocol.ts';
import type { LaunchProfile } from '../src/types/org.ts';

const repo = new URL('..', import.meta.url);
const profileSource = new URL('.pi/manifold/profiles/pm-managed.json', repo);
const skillSource = new URL('.pi/manifold/profiles/pm-managed/SKILL.md', repo);

function pmFixture(t: { after(fn: () => void): void }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'manifold-pm-')));
  mkdirSync(join(root, '.pi/manifold/profiles'), { recursive: true });
  // Keep only the original identities: the PM layout deliberately shares workers across
  // teams, so the elastic pool must not hand out fresh seats here.
  const profile = JSON.parse(readFileSync(profileSource, 'utf8'));
  const original = ['lead', 'arch-1', 'eng-1', 'eng-2', 'rev-1', 'pm-1', 'pm-2'];
  profile.agents = profile.agents.filter((agent: { id: string }) => original.includes(agent.id));
  // The tracked profile points at the owner's issue directory, which exists on one machine only.
  profile.issue.path = root;
  // The PM owns its work team, so the fixture grants pm-work composition to the pm role.
  writeFileSync(join(root, '.pi/manifold/profiles/pm-managed.json'), JSON.stringify(profile));
  writeFileSync(join(root, '.pi/manifold/config.json'), JSON.stringify({
    format: 1,
    projectId: 'pm_test',
    active: 'pm-managed',
    limits: { maxActiveAttempts: 9, reservedAttempts: 1 },
    profiles: { 'pm-managed': { mode: 'clone' } },
  }));
  const stores: Store[] = [];
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, open: () => { const store = new Store(root); stores.push(store); return store; } };
}

type Opened = ReturnType<ReturnType<typeof pmFixture>['open']>;
type Binding = ReturnType<Opened['bind']>;

const engMembers = [
  { agent: 'lead', role: 'lead' },
  { agent: 'arch-1', role: 'architect' },
  { agent: 'eng-1', role: 'engineer' },
  { agent: 'eng-2', role: 'engineer' },
  { agent: 'rev-1', role: 'reviewer' },
];
const pmMembers = [
  { agent: 'lead', role: 'lead' },
  { agent: 'pm-1', role: 'pm' },
  { agent: 'pm-2', role: 'pm' },
];
const pmWorkMembers = [
  { agent: 'pm-1', role: 'pm' },
  { agent: 'pm-2', role: 'pm' },
  { agent: 'arch-1', role: 'architect' },
  { agent: 'eng-1', role: 'engineer' },
  { agent: 'eng-2', role: 'engineer' },
  { agent: 'rev-1', role: 'reviewer' },
];

function createTeam(store: Opened, lead: Binding, template: string, members: any[], requestId: string) {
  const created = OrgMutationEnvelopeSchema.parse(store.execute(lead, {
    op: 'team.compose', requestId, template, size: members.length,
    reason: 'PM coordination probe', launch: false,
  })).result.team!;
  liveMembers(store, created.id);
  return created;
}
function createTask(store: Opened, actor: Binding, requestId: string, kind: string) {
  return OrgMutationEnvelopeSchema.parse(store.execute(actor, {
    op: 'task.create', requestId, feature: 'feature-' + requestId, kind, body: 'PM probe work',
  })).result.task!;
}
function assign(store: Opened, actor: Binding, request: {
  requestId: string; task: string; team: string; assignee: string; parent?: string;
  claims?: Array<{ kind: 'path' | 'shared-resource'; scope: string }>;
}) {
  return OrgMutationEnvelopeSchema.parse(store.execute(actor, {
    op: 'assign', requestId: request.requestId, task: request.task, team: request.team,
    assignee: request.assignee, ...(request.parent ? { parent: request.parent } : {}),
    goal: 'PM probe', acceptance: 'evidence', claims: request.claims ?? [],
  })).result.assignment!;
}
function view(store: Opened, binding: Binding, assignment: string) {
  return AssignmentPageSchema.parse(store.execute(binding, { op: 'org.assignments' }))
    .items.find(item => item.id === assignment);
}
function expectationRows(store: Opened, assignment: string) {
  return (store.database.all('SELECT owner,awaited_phase,state FROM expectations WHERE assignment=? ORDER BY rowid', assignment) as
    Array<{ owner: string; awaited_phase: string; state: string }>)
    .map(row => ({ owner: row.owner, awaited_phase: row.awaited_phase, state: row.state }));
}
function handshakes(store: Opened, assignment: string) {
  return store.database.all('SELECT sender,recipient,body FROM messages WHERE correlation=? ORDER BY seq', assignment) as
    Array<{ sender: string; recipient: string; body: string }>;
}
function count(store: Opened, table: string) {
  return Number((store.database.get('SELECT COUNT(*) AS n FROM ' + table) as { n: number }).n);
}

test('proposed inactive PM profile has one owner channel and exact DeepSeek Flash/high settings', t => {
  const f = pmFixture(t);
  const loaded = loadActiveConfiguration(f.root);
  assert.equal(loaded.mode, 'profile');
  assert.equal(loaded.active, 'pm-managed');
  assert.equal(loaded.manifest.humanFacingRole, 'lead');
  assert.deepEqual(loaded.manifest.agents.filter(agent => agent.role === 'lead').map(agent => agent.id),
    ['lead']);
  assert.deepEqual(loaded.manifest.agents.filter(agent => agent.role === 'pm').map(agent => agent.id).sort(),
    ['pm-1', 'pm-2']);
  assert.deepEqual([...loaded.manifest.teamIds].sort(), ['eng', 'pm', 'pm-work']);
  assert.ok(loaded.teams);
  const pmTemplate = resolveTemplate(loaded.teams!, 'pm');
  const workTemplate = resolveTemplate(loaded.teams!, 'pm-work');
  assert.equal(pmTemplate.topology.mode, 'hub');
  assert.equal(pmTemplate.topology.convergerRole, 'lead');
  assert.equal(workTemplate.topology.mode, 'hub');
  assert.equal(workTemplate.topology.convergerRole, 'pm');
  assert.equal(loaded.teams!.permissions.pm.mayAssign, true);
  assert.equal(loaded.teams!.permissions.pm.mayDispatch, true);
  assert.deepEqual(loaded.teams!.permissions.pm.compose,
    { templates: ['research-elastic', 'eng-elastic'], topologies: ['hub'] });
  assert.deepEqual(loaded.teams!.permissions.pm.scale,
    { templates: ['pm-work', 'research-elastic', 'eng-elastic'], scope: 'own' });
  assert.equal(loaded.teams!.permissions.pm.retireOwn, 'own');
  assert.equal(loaded.teams!.permissions.engineer.mayAssign, false);
  assert.equal(loaded.teams!.permissions.engineer.mayDispatch, false);
  const pmLaunch: LaunchProfile | undefined = loaded.teams!.launchProfiles?.['pm'];
  assert.ok(pmLaunch, 'missing pm launch profile');
  assert.equal(pmLaunch.model, 'deepseek/deepseek-flash');
  assert.deepEqual(pmLaunch.arguments, ['--thinking', 'high', '--skill',
    '.pi/manifold/profiles/pm-managed/SKILL.md', '--append-system-prompt',
    '.pi/manifold/profiles/pm-managed/SKILL.md']);
  for (const id of ['architect', 'engineer', 'reviewer']) {
    const launch: LaunchProfile | undefined = loaded.teams!.launchProfiles?.[id];
    assert.ok(launch, 'missing launch profile ' + id);
    assert.equal(launch.model, 'deepseek/deepseek-flash');
    assert.ok(launch.arguments.includes('--thinking') && launch.arguments.includes('high'));
  }
  assert.equal(existsSync(skillSource), true);
  const skill = readFileSync(skillSource, 'utf8');
  assert.match(skill, /only owner channel/i);
  assert.match(skill, /unrelated PM must not finalize or complete/i);
  assert.equal(loaded.limits.maxActiveAttempts, 9);
});

test('lead supervises a workstream while the PM owns its child rework and completion cycle', t => {
  const f = pmFixture(t), store = f.open();
  const lead = store.bind('lead', 'lead-session');
  const pmOne = store.bind('pm-1', 'pm-one-session');
  const pmTwo = store.bind('pm-2', 'pm-two-session');
  const engineer = store.bind('eng-1', 'engineer-session');
  const engTeam = createTeam(store, lead, 'eng', engMembers, 'team-eng');
  const pmWorkTeam = createTeam(store, lead, 'pm-work', pmWorkMembers, 'team-pm-work');
  const pmTeam = createTeam(store, lead, 'pm', pmMembers, 'team-pm');
  assert.equal(engTeam.state, 'active');
  assert.equal(engTeam.template, 'eng');
  assert.equal(Number(store.database.get("SELECT COUNT(*) AS n FROM team_members WHERE agent='pm-1' AND left_at IS NULL")!.n), 2);
  assert.equal(Number(store.database.get("SELECT COUNT(*) AS n FROM team_members WHERE agent='eng-1' AND left_at IS NULL")!.n), 2);

  const workstreamTask = createTask(store, lead, 'workstream-task', 'workstream');
  const workstream = assign(store, lead, {
    requestId: 'workstream-assign', task: workstreamTask.id, team: pmTeam.id, assignee: 'pm-1',
  });
  assert.equal(workstream.assigner, 'lead');
  assert.equal(workstream.assignee, 'pm-1');

  const childTask = createTask(store, pmOne, 'child-task', 'task');
  assert.equal(createTask(store, pmOne, 'child-task', 'task').id, childTask.id);
  const child = assign(store, pmOne, {
    requestId: 'child-assign', task: childTask.id, team: pmWorkTeam.id, assignee: 'eng-1',
    parent: workstream.id, claims: [{ kind: 'path', scope: 'src/pm-child.ts' }],
  });
  assert.equal(child.claims.length, 1);
  assert.equal(child.assigner, 'pm-1');
  assert.equal(child.assignee, 'eng-1');
  assert.equal(child.parent, workstream.id);
  assert.deepEqual(handshakes(store, child.id).map(message => message.recipient), ['eng-1']);
  assert.deepEqual(expectationRows(store, child.id), [
    { owner: 'pm-1', awaited_phase: 'reported', state: 'waiting' },
  ]);
  assert.equal(view(store, pmTwo, child.id), undefined);
  assert.ok(view(store, lead, child.id));

  store.execute(engineer, { op: 'report', requestId: 'child-report-1', assignment: child.id,
    evidence: 'first implementation' });
  assert.equal(view(store, pmOne, child.id)!.nextAction, 'finalize');
  assert.equal(view(store, lead, child.id)!.state, 'reported');
  assert.deepEqual(store.watchdog(pmOne, Date.now()).map(event => [event.awaitedPhase, event.state]),
    [['reported', 'fulfilled']]);
  assert.deepEqual(store.watchdog(lead, Date.now()), []);
  assert.deepEqual(store.watchdog(pmTwo, Date.now()), []);

  const rework = { op: 'finalize', requestId: 'child-rework', assignment: child.id,
    decision: 'rework', rationale: 'tighten the evidence' } as const;
  store.execute(pmOne, rework);
  assert.equal(view(store, engineer, child.id)!.nextAction, 'report');
  assert.equal(OrgMutationEnvelopeSchema.parse(store.execute(pmOne, rework)).result.assignment!.state,
    'assigned');
  assert.equal(Number(store.database.get("SELECT COUNT(*) AS n FROM assignment_phases WHERE assignment=? AND phase='rework'", child.id)!.n), 1);

  store.execute(engineer, { op: 'report', requestId: 'child-report-2', assignment: child.id,
    evidence: 'second implementation' });
  store.execute(pmOne, { op: 'finalize', requestId: 'child-accept', assignment: child.id,
    decision: 'accept' });
  store.execute(engineer, { op: 'complete', requestId: 'child-complete', assignment: child.id,
    evidence: 'decision acknowledged' });
  assert.deepEqual(expectationRows(store, child.id).filter(row => row.state === 'waiting'), [
    { owner: 'eng-1', awaited_phase: 'completed', state: 'waiting' },
  ]);
  assert.deepEqual(store.watchdog(pmOne, Date.now()).map(event => event.awaitedPhase),
    ['completion_sent']);
  assert.deepEqual(store.watchdog(lead, Date.now()), []);

  const childCompleted = OrgMutationEnvelopeSchema.parse(store.execute(pmOne, {
    op: 'finalize', requestId: 'child-close', assignment: child.id, decision: 'accept',
  })).result.assignment!;
  assert.equal(childCompleted.state, 'completed');
  assert.ok(childCompleted.claims.every(claim => claim.releasedAt !== null));
  assert.equal(store.database.get('SELECT state FROM tasks WHERE id=?', childTask.id)!.state, 'done');
  assert.deepEqual(expectationRows(store, child.id).filter(row => row.awaited_phase === 'completed'),
    [{ owner: 'eng-1', awaited_phase: 'completed', state: 'fulfilled' }]);
  assert.deepEqual(store.watchdog(engineer, Date.now()).map(event => event.awaitedPhase), ['completed']);
  assert.deepEqual(store.watchdog(lead, Date.now()), []);

  const digest = { outcome: 'completed', evidence: ['src/pm-child.ts'], blockers: [], nextDecision: 'accept workstream' };
  const sent: any = store.execute(pmOne, { op: 'send', requestId: 'digest-1', to: 'lead',
    conversationId: 'workstream-' + workstream.id, body: JSON.stringify(digest) });
  assert.equal(sent.result.accepted, true);
  const leadMail = store.database.all("SELECT body FROM messages WHERE recipient='lead' ORDER BY seq") as
    Array<{ body: string }>;
  assert.equal(leadMail.length, 1);
  assert.deepEqual(JSON.parse(leadMail[0].body), digest);
  assert.ok(handshakes(store, child.id).every(message => message.recipient !== 'lead'));

  store.execute(pmOne, { op: 'report', requestId: 'workstream-report', assignment: workstream.id,
    evidence: 'child complete; digest sent to lead' });
  assert.deepEqual(store.watchdog(lead, Date.now()).map(event => event.awaitedPhase), ['reported']);
  store.execute(lead, { op: 'finalize', requestId: 'workstream-accept', assignment: workstream.id,
    decision: 'accept' });
  store.execute(pmOne, { op: 'complete', requestId: 'workstream-complete', assignment: workstream.id,
    evidence: 'decision acknowledged' });
  const workstreamCompleted = OrgMutationEnvelopeSchema.parse(store.execute(lead, {
    op: 'finalize', requestId: 'workstream-close', assignment: workstream.id, decision: 'accept',
  })).result.assignment!;
  assert.equal(workstreamCompleted.state, 'completed');
  assert.equal(store.database.get('SELECT state FROM tasks WHERE id=?', workstreamTask.id)!.state, 'done');
  const parentRows = expectationRows(store, workstream.id);
  assert.ok(parentRows.some(row => row.owner === 'lead' && row.awaited_phase === 'reported' && row.state === 'fulfilled'));
  assert.ok(parentRows.some(row => row.owner === 'pm-1' && row.awaited_phase === 'finalized' && row.state === 'fulfilled'));
  assert.ok(parentRows.some(row => row.owner === 'lead' && row.awaited_phase === 'completion_sent' && row.state === 'fulfilled'));
  assert.ok(parentRows.some(row => row.owner === 'pm-1' && row.awaited_phase === 'completed' && row.state === 'fulfilled'));
  assert.ok(parentRows.every(row => row.owner !== 'eng-1'));
  const childRows = expectationRows(store, child.id);
  assert.ok(childRows.some(row => row.owner === 'pm-1' && row.awaited_phase === 'reported' && row.state === 'fulfilled'));
  assert.ok(childRows.some(row => row.owner === 'eng-1' && row.awaited_phase === 'finalized' && row.state === 'fulfilled'));
  assert.ok(childRows.some(row => row.owner === 'pm-1' && row.awaited_phase === 'completion_sent' && row.state === 'fulfilled'));
  assert.ok(childRows.some(row => row.owner === 'eng-1' && row.awaited_phase === 'completed' && row.state === 'fulfilled'));
  assert.ok(childRows.every(row => row.owner !== 'lead'));
});

test('role and routing denial keep one owner channel and unrelated PM blocked', t => {
  const f = pmFixture(t), store = f.open();
  const lead = store.bind('lead', 'lead-session');
  const pmOne = store.bind('pm-1', 'pm-one-session');
  const pmTwo = store.bind('pm-2', 'pm-two-session');
  const engineer = store.bind('eng-1', 'engineer-session');
  const engineerTwo = store.bind('eng-2', 'engineer-two-session');
  const pmWorkTeam = createTeam(store, lead, 'pm-work', pmWorkMembers, 'team-pm-work');
  createTeam(store, lead, 'pm', pmMembers, 'team-pm');
  const childTask = createTask(store, pmOne, 'child-denial', 'task');
  const child = assign(store, pmOne, {
    requestId: 'child-denial-assign', task: childTask.id, team: pmWorkTeam.id, assignee: 'eng-1',
  });

  assert.throws(() => store.execute(pmTwo, { op: 'finalize', requestId: 'other-pm',
    assignment: child.id, decision: 'accept' }), { code: 'DENIED' });
  assert.throws(() => store.execute(engineer, { op: 'finalize', requestId: 'worker-finalize',
    assignment: child.id, decision: 'accept' }), { code: 'DENIED' });
  assert.throws(() => store.execute(engineer, { op: 'assign', requestId: 'worker-assign',
    task: childTask.id, team: pmWorkTeam.id, assignee: 'eng-1', goal: 'x', acceptance: 'y' }),
  { code: 'DENIED' });
  assert.throws(() => store.execute(engineer, { op: 'team.compose', requestId: 'worker-team',
    template: 'eng', size: engMembers.length, reason: 'not permitted', launch: false }), { code: 'DENIED' });
  assert.throws(() => store.execute(engineer, { op: 'send', requestId: 'worker-lead',
    to: 'lead', conversationId: 'bypass', body: 'peer attempt' }), { code: 'DENIED' });

  assert.throws(() => store.execute(pmTwo, { op: 'report', requestId: 'other-pm-report',
    assignment: child.id, evidence: 'not mine' }), { code: 'DENIED' });
  assert.throws(() => store.execute(pmOne, { op: 'team.compose', requestId: 'pm-team-create',
    template: 'pm', size: pmMembers.length, reason: 'not permitted', launch: false }), { code: 'DENIED' });
  assert.equal(view(store, pmTwo, child.id), undefined);
  assert.equal(view(store, engineerTwo, child.id), undefined);
  assert.ok(view(store, lead, child.id));

  const sends: Array<[Binding, string, string]> = [
    [pmOne, 'eng-1', 'pm-to-worker'],
    [engineer, 'pm-1', 'worker-to-pm'],
    [pmOne, 'lead', 'pm-to-lead'],
    [lead, 'pm-1', 'lead-to-pm'],
    [pmOne, 'pm-2', 'pm-to-pm'],
  ];
  for (const [binding, to, requestId] of sends) {
    const result: any = store.execute(binding, { op: 'send', requestId,
      to, conversationId: 'pm-routing', body: 'routing probe' });
    assert.equal(result.result.accepted, true, requestId);
  }
});

test('PM delegation honors claim conflicts and per-assignment claim caps', t => {
  const f = pmFixture(t), store = f.open();
  const lead = store.bind('lead', 'lead-session');
  const pmOne = store.bind('pm-1', 'pm-one-session');
  const pmTwo = store.bind('pm-2', 'pm-two-session');
  const pmWorkTeam = createTeam(store, lead, 'pm-work', pmWorkMembers, 'team-pm-work');
  createTeam(store, lead, 'pm', pmMembers, 'team-pm');
  const first = createTask(store, pmOne, 'claim-first', 'task');
  assert.equal(createTask(store, pmOne, 'claim-first', 'task').id, first.id);
  const firstAssignment = assign(store, pmOne, { requestId: 'claim-first-assign', task: first.id,
    team: pmWorkTeam.id, assignee: 'eng-1', claims: [{ kind: 'path', scope: 'src/shared.ts' }] });
  assert.equal(firstAssignment.claims.length, 1);
  const second = createTask(store, pmTwo, 'claim-second', 'task');
  assert.throws(() => assign(store, pmTwo, { requestId: 'claim-conflict', task: second.id,
    team: pmWorkTeam.id, assignee: 'eng-2', claims: [{ kind: 'path', scope: 'src/shared.ts' }] }),
  { code: 'CONFLICT' });
  assert.equal(count(store, 'assignments'), 1);
  assert.equal(count(store, 'claims'), 1);

  const third = createTask(store, pmTwo, 'claim-third', 'task');
  const tooMany = Array.from({ length: 5 }, (_, index) => ({
    kind: 'path' as const, scope: 'src/claim-' + index + '.ts',
  }));
  assert.throws(() => assign(store, pmTwo, { requestId: 'claim-limit', task: third.id,
    team: pmWorkTeam.id, assignee: 'eng-2', claims: tooMany }), { code: 'LIMIT' });
  assert.equal(count(store, 'assignments'), 1);
  assert.equal(count(store, 'claims'), 1);
});
