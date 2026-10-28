import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadActiveConfiguration } from '../src/loader/index.ts';
import { IssueService } from '../src/issues.ts';
import { ISSUE_TEMPLATE_VERSION } from '../src/types/issue.ts';
import type { IssueConfig } from '../src/types/issue.ts';
import { RequestSchema } from '../src/types/protocol.ts';
import { composeExpanded } from '../src/loader/compose.ts';

type Config = IssueConfig;

function project(t: test.TestContext, issue: Config | null = { active: true }, fillPath = true) {
  const root = mkdtempSync(join(tmpdir(), 'manifold-issue-'));
  mkdirSync(join(root, '.pi/manifold'), { recursive: true });
  const issues = join(root, 'issues');
  mkdirSync(issues, { recursive: true });
  const value: Record<string, unknown> = {
    format: 1, projectId: 'issue_proj', humanFacingRole: 'owner',
    roles: { owner: { sendTo: [] }, worker: { sendTo: [] } },
    teamIds: ['main'],
    agents: [{ id: 'owner', role: 'owner', team: 'main' }, { id: 'worker', role: 'worker', team: 'main' }],
    connection: { serversEnv: 'MANIFOLD_ISSUE_TEST', auth: { mode: 'none' } },
    limits: { maxActiveAttempts: 8, reservedAttempts: 1 },
  };
  if (issue !== null) value.issue = fillPath && issue.path === undefined && issue.active ? { ...issue, path: issues } : issue;
  writeFileSync(join(root, '.pi/manifold/project.json'), JSON.stringify(value));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, issues };
}

function service(f: ReturnType<typeof project>, overrides: Partial<Config> = {}) {
  return new IssueService('issue_proj', { active: true, path: f.issues, ...overrides },
    { agent: 'worker', role: 'worker' });
}

function report(overrides: Record<string, unknown> = {}) {
  return {
    requestId: 'req-1', category: 'bug', templateVersion: ISSUE_TEMPLATE_VERSION,
    title: 'Team compose fails on a missing slot',
    summary: 'Composing a pipeline without a declared slot returns an error instead of the declared bounds.',
    severity: 'major', affected: 'manifold op team.compose',
    evidence: 'Calling {"op":"team.compose"} returned INVALID_REQUEST. Expected the declared slot; actual missing slot.',
    steps: '1. Compose pipeline with one slot.', expected: 'Slot accepted.', actual: 'INVALID_REQUEST.',
    reproducibility: 'always',
    ...overrides,
  } as Record<string, unknown>;
}

const files = (f: ReturnType<typeof project>) => readdirSync(f.issues).filter(name => name.endsWith('.json'));

test('issue config is optional and fails closed when active is incomplete', t => {
  const off = project(t, null);
  assert.equal(loadActiveConfiguration(off.root).manifest.issue, undefined);
  assert.throws(() => new IssueService('issue_proj', { active: false }, { agent: 'worker', role: 'worker' })
    .template('bug'), { code: 'INACTIVE' });
  assert.throws(() => loadActiveConfiguration(project(t, { active: true }, false).root), { code: 'INVALID_REQUEST' });
  assert.throws(() => loadActiveConfiguration(project(t, { active: true, path: 'git@github.com:org/repo.git' }).root), /clone/);
  assert.throws(() => loadActiveConfiguration(project(t, { active: true, path: './issues' }).root), { code: 'INVALID_REQUEST' });
  assert.throws(() => loadActiveConfiguration(project(t, { active: true, path: join(tmpdir(), 'missing-issue-dir-xyz') }).root),
    { code: 'STORAGE_UNAVAILABLE' });
});

test('the issue block is part of the policy digest', t => {
  const on = project(t), off = project(t, null);
  assert.notEqual(loadActiveConfiguration(on.root).policyDigest, loadActiveConfiguration(off.root).policyDigest);
});

test('template returns the exact category contract and version', t => {
  const s = service(project(t));
  const template = s.template('bug');
  assert.equal(template.skill, 'manifold-issue');
  assert.equal(template.templateVersion, ISSUE_TEMPLATE_VERSION);
  assert.deepEqual(template.required, ['title', 'summary', 'severity', 'affected', 'evidence',
    'steps', 'expected', 'actual', 'reproducibility']);
  assert.equal(template.fields.steps.type, 'string');
  assert.equal(template.fields.reproducibility.type, 'enum');
  assert.throws(() => s.template('nope'), { code: 'INVALID_REQUEST' });
});

test('open writes one JSON and one Markdown file with server-filled identity', t => {
  const f = project(t), s = service(f);
  const result = s.open(report() as never) as { created: string };
  assert.match(result.created, /^ISS-/);
  assert.equal(files(f).length, 1);
  assert.ok(readdirSync(f.issues).some(name => name.endsWith('.md')));
  const record = JSON.parse(readFileSync(join(f.issues, result.created + '.json'), 'utf8'));
  assert.equal(record.schemaVersion, 1);
  assert.equal(record.projectId, 'issue_proj');
  assert.equal(record.occurrences[0].agent, 'worker');
  assert.equal(record.occurrences[0].role, 'worker');
  assert.equal(record.reportCount, 1);
  assert.match(readFileSync(join(f.issues, result.created + '.md'), 'utf8'), /Team compose fails/);
});

test('an exact fingerprint extends and keeps the maximum severity', t => {
  const f = project(t), s = service(f);
  const first = s.open(report() as never) as { created: string };
  const second = s.open(report({ requestId: 'req-2', severity: 'blocker' }) as never) as
    { extended: string; reportCount: number };
  assert.equal(second.extended, first.created);
  assert.equal(second.reportCount, 2);
  const record = JSON.parse(readFileSync(join(f.issues, first.created + '.json'), 'utf8'));
  assert.equal(record.occurrences.length, 2);
  assert.equal(record.severity, 'blocker');
});

test('a near match conflicts, forceNew needs a reason, and extend is explicit', t => {
  const f = project(t), s = service(f);
  const first = s.open(report({ title: 'Compose drops the declared slot', affected: 'team.compose' }) as never) as
    { created: string };
  assert.throws(() => s.open(report({ requestId: 'near', title: 'Compose ignores declared slots',
    affected: 'team.compose' }) as never), { code: 'CONFLICT', message: /Near match/ });
  assert.throws(() => s.open(report({ requestId: 'forced', title: 'Compose ignores declared slots',
    affected: 'team.compose', forceNew: true }) as never), { code: 'INVALID_REQUEST', message: /newReason/ });
  const forced = s.open(report({ requestId: 'forced-2', title: 'Compose ignores declared slots',
    affected: 'team.compose', forceNew: true, newReason: 'No error is returned at all.' }) as never) as
    { created: string };
  assert.notEqual(forced.created, first.created);
  const extended = s.open(report({ requestId: 'explicit-extend', title: 'Unrelated wording',
    affected: 'other', extend: first.created }) as never) as { extended: string };
  assert.equal(extended.extended, first.created);
});

test('a stable requestId replays instead of appending twice', t => {
  const f = project(t), s = service(f);
  const first = s.open(report() as never) as { created: string };
  const again = s.open(report() as never) as { created: string; replayed?: boolean };
  assert.equal(again.created, first.created);
  assert.equal(again.replayed, true);
  assert.equal(files(f).length, 1);
  assert.throws(() => s.open(report({ title: 'Different input' }) as never),
    { code: 'CONFLICT', message: /different input/ });
});

test('placeholders, secrets, stale templates and missing fields are refused without a write', t => {
  const f = project(t), s = service(f);
  assert.throws(() => s.open(report({ steps: 'TBD' }) as never), { code: 'INVALID_REQUEST', message: /Placeholder/ });
  assert.throws(() => s.open(report({ requestId: 'secret',
    evidence: 'Authorization: Bearer abcdefghijklmnop1234' }) as never),
  { code: 'INVALID_REQUEST', message: /secret/ });
  assert.throws(() => s.open(report({ requestId: 'stale', templateVersion: 'v1-old' }) as never),
    { code: 'INVALID_REQUEST', message: /stale/ });
  const { steps: _steps, ...missing } = report({ requestId: 'missing' });
  assert.throws(() => s.open(missing as never), { code: 'INVALID_REQUEST', message: /Missing required field: steps/ });
  assert.equal(files(f).length, 0);
});

test('caps separate new issues from extensions', t => {
  const f = project(t), s = service(f);
  const titles = ['Broker retry lost', 'Ack receipt duplicated', 'Slot bound ignored',
    'Digest warning stale', 'Menu escape swallowed'];
  const affected = ['mail.send', 'ack', 'team.compose', 'status', 'menu'];
  for (let index = 0; index < 5; index += 1)
    s.open(report({ requestId: 'cap-' + index, title: titles[index], affected: affected[index] }) as never);
  assert.throws(() => s.open(report({ requestId: 'cap-6', title: 'Unrelated sixth problem', affected: 'rebind' }) as never),
    { code: 'LIMIT', message: /New issue limit/ });
  const extended = project(t), e = service(extended);
  const first = e.open(report() as never) as { created: string };
  for (let index = 0; index < 19; index += 1)
    e.open(report({ requestId: 'ext-' + index, extend: first.created }) as never);
  assert.throws(() => e.open(report({ requestId: 'ext-20', extend: first.created }) as never),
    { code: 'LIMIT', message: /occurrences per 24h/ });
});

test('both ops parse through RequestSchema', () => {
  assert.equal(RequestSchema.parse({ op: 'issue.template', category: 'bug' }).op, 'issue.template');
  assert.equal(RequestSchema.parse({ op: 'issue.open', ...report() }).op, 'issue.open');
  assert.throws(() => RequestSchema.parse({ op: 'issue.open', ...report(), extra: true }));
  assert.throws(() => RequestSchema.parse({ op: 'issue.template', category: 'unknown' }));
});

test('the issue path performs no git operation', () => {
  const source = readFileSync(join(import.meta.dirname, '..', 'src/issues.ts'), 'utf8');
  assert.doesNotMatch(source, /child_process|execSync|spawnSync|simple-git/);
});

test('profile composition preserves or rejects the issue block', t => {
  const on = project(t);
  const manifest = loadActiveConfiguration(on.root).manifest;
  const base = { name: 'a', sourceDigest: 'a', manifest, teams: undefined };
  assert.equal(composeExpanded([base, { ...base, name: 'b', sourceDigest: 'b' }], on.root).manifest.issue?.active, true);
  const conflicting = structuredClone(manifest);
  conflicting.issue = { active: true, path: join(on.root, 'other') };
  assert.throws(() => composeExpanded([base, { ...base, name: 'c', sourceDigest: 'c', manifest: conflicting }], on.root),
    { code: 'CONFLICT', message: /issue block/ });
});
