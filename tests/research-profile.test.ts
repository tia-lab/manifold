import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { validateProfile } from '../src/loader/schema.ts';
import { expandProfile } from '../src/loader/expand.ts';
import { canSend } from '../src/policy.ts';
import { resolveTemplate, taskTemplate } from '../src/teams-blueprint.ts';
import { validateTeamMembers } from '../src/coordination.ts';
import { planPane, type TabSnapshot } from '../src/panes.ts';
import type { TeamsBlueprint } from '../src/types/org.ts';

const root = realpathSync(resolve(import.meta.dirname, '..'));
const readJson = (path: string) => JSON.parse(readFileSync(resolve(root, path), 'utf8'));
const profile = validateProfile(readJson('.pi/manifold/profiles/research.json'));
const { manifest, teams } = expandProfile(profile, 'manifold', root);
assert.ok(teams);
const template = resolveTemplate(teams, 'research');
const researchers = manifest.agents.filter(agent => agent.team === 'research');
const members = [{ agent: 'lead', role: 'lead' }, ...researchers.map(agent =>
  ({ agent: agent.id, role: agent.role, profile: 'researcher' }))];

test('research profile retains engineering and has exactly eight researchers and one author', () => {
  const existing = validateProfile(readJson('.pi/manifold/profiles/manifold.json'));
  for (const agent of existing.agents) assert.deepEqual(manifest.agents.find(a => a.id === agent.id), agent);
  assert.deepEqual(profile.teams!.templates.eng, existing.teams!.templates.eng);
  assert.equal(manifest.humanFacingRole, 'lead');
  assert.equal(researchers.length, 8);
  assert.deepEqual(researchers.filter(a => a.role === 'research-author').map(a => a.id), ['research-1']);
  assert.equal(researchers.filter(a => a.role === 'researcher').length, 7);
  assert.ok(researchers.every(a => a.parentId === 'lead'));
  assert.equal(manifest.maxActiveAttempts, 13);
  assert.equal(teams.caps.maxActiveAssignments, 11);
  assert.doesNotThrow(() => validateTeamMembers(template, members, manifest, teams.caps.maxMembersPerTeam));
  assert.throws(() => validateTeamMembers(template, members.slice(1), manifest, teams.caps.maxMembersPerTeam));
  assert.throws(() => validateTeamMembers(template, [...members, members[1]!], manifest, teams.caps.maxMembersPerTeam));
});

test('researchers can discuss with each other and lead, but not bypass into engineering routes', () => {
  for (const from of researchers) {
    assert.ok(canSend(manifest, 'lead', from.id));
    assert.ok(canSend(manifest, from.id, 'lead'));
    for (const to of researchers) if (from.id !== to.id) assert.ok(canSend(manifest, from.id, to.id));
    assert.equal(canSend(manifest, from.id, 'eng-1'), false);
    assert.equal(canSend(manifest, 'eng-1', from.id), false);
    const permissions: TeamsBlueprint['permissions'][string] = teams.permissions[from.role]!;
    assert.equal(permissions.mayAssign, false);
    assert.equal(permissions.mayDispatch, false);
    assert.equal(permissions.mayRetireTeam, false);
    assert.deepEqual(permissions.mayCreateTeam, []);
  }
  assert.ok(teams.permissions.lead!.mayCreateTeam.includes('research'));
  assert.equal(template.topology.mode, 'hub');
  assert.equal(template.topology.convergerRole, 'lead');
});

test('research tasks expose scan, challenge and exclusive-author synthesis guidance', () => {
  for (const kind of ['research-scan', 'research-challenge', 'research-synthesis']) {
    assert.equal(taskTemplate(teams, kind).id, 'research');
  }
  const hint = teams.taskKinds['research-synthesis']!.plannerHint!;
  assert.match(hint, /only to research-1/);
  assert.match(hint, /sole final-report path claim/);
  const skill = readFileSync(resolve(root, '.pi/manifold/profiles/research/SKILL.md'), 'utf8');
  for (const required of ['competing explanations', 'explicit uncertainty', 'Four elimination gates', 'ADOPT, ADAPT, REJECT or DEFER', 'different researcher', 'not implement a task-kind-to-']) {
    assert.ok(skill.includes(required), required);
  }
  assert.match(skill, /only candidates that passed all four gates/);
  assert.match(hint, /only candidates that passed all four gates/);
  assert.doesNotMatch(JSON.stringify(profile), /occam/i);
  assert.doesNotMatch(skill, /occam_reason|Required Occam preflight/);
});

test('worker launch profile loads only the standalone research skill without supplying lead identity', () => {
  const launch = teams.launchProfiles!.researcher!;
  assert.equal(launch.model, 'deepseek/deepseek-flash');
  assert.equal(launch.cwd, root);
  assert.equal(launch.newTab, false);
  assert.equal(launch.pane, undefined);
  assert.deepEqual(launch.arguments, ['--thinking', 'high', '--skill',
    '.pi/manifold/profiles/research/SKILL.md', '--append-system-prompt',
    '.pi/manifold/profiles/research/SKILL.md']);
  assert.equal(template.memberSlots.find(s => s.role === 'lead')!.profile, undefined);
  assert.equal(template.memberSlots.filter(s => s.profile === 'researcher').reduce((n, s) => n + s.count, 0), 8);
  assert.equal(template.bounds.maxConcurrentAssignments, 8);
});

test('eight researcher panes plan as two full 2x2 pages, without launching anything', () => {
  const tabs: TabSnapshot[] = [];
  const directions: string[] = [];
  for (const [index, agent] of researchers.entries()) {
    const plan = planPane(tabs, 'team-research');
    const pane = { pane: `test:p${index}`, agent: agent.id };
    if (plan.action === 'create') tabs.push({ tabId: `tab-${tabs.length}`, label: plan.label, panes: [pane] });
    else if (plan.action === 'split') {
      tabs.find(t => t.tabId === plan.tabId)!.panes.push(pane);
      directions.push(plan.direction);
    } else assert.fail('All planned panes are occupied; reuse is unexpected');
  }
  assert.deepEqual(tabs.map(tab => tab.panes.length), [4, 4]);
  assert.deepEqual(directions, ['right', 'down', 'down', 'right', 'down', 'down']);
});
