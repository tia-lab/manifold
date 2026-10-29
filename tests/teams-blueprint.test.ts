import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { teamsBlueprintDigest, validateTeamsBlueprint } from '../src/teams-blueprint.ts';
import { validateProfile } from '../src/loader/schema.ts';
import { expandProfile } from '../src/loader/expand.ts';
import { OrgStatusSchema } from '../src/types/protocol.ts';
import { fixture } from './helpers.ts';

function teamsBlueprint(): any {
  return {
    version: 1,
    templates: {
      pipeline: {
        memberSlots: [{ role: 'lead', count: 1 }, { role: 'worker', count: 2 }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 3, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['implement', 'discuss'],
        retirePolicy: { mode: 'owner' },
      },
      mesh: {
        memberSlots: [{ role: 'lead', count: 1 }, { role: 'worker', count: 2 }],
        topology: { mode: 'mesh', rounds: 1, convergerRole: 'lead' },
        bounds: { minMembers: 2, maxMembers: 3, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['discuss'],
        retirePolicy: { mode: 'owner' },
      },
    },
    taskKinds: { implement: { template: 'pipeline' }, discuss: { template: 'mesh' } },
    caps: { maxTeams: 8, maxMembersPerTeam: 8, maxActiveAssignments: 8, maxClaimsPerAssignment: 4, meshMaxRounds: 2 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true, compose: { templates: ['pipeline', 'mesh'] }, scale: { templates: ['pipeline', 'mesh'], scope: 'all' }, retireOwn: 'all' },
      lead: { mayAssign: true, mayDispatch: false, retireOwn: 'none' },
    },
  };
}
test('conflicting launch profiles for one role are rejected', () => {
  const conflict = teamsBlueprint();
  conflict.templates.pipeline.memberSlots = [
    { role: 'lead', count: 1 },
    { role: 'worker', count: 1, profile: 'alpha' },
    { role: 'worker', count: 1, profile: 'beta' },
  ];
  assert.throws(() => validateTeamsBlueprint(conflict),
    { code: 'INVALID_REQUEST', message: /conflicting launch profiles/ });
  const same = teamsBlueprint();
  same.templates.pipeline.memberSlots = [
    { role: 'lead', count: 1 },
    { role: 'worker', count: 1, profile: 'alpha' },
    { role: 'worker', count: 1, profile: 'alpha' },
  ];
  assert.ok(validateTeamsBlueprint(same));
});

test('teamsBlueprint is strict, versioned, bounded and defaults caps fail-closed', () => {
  const valid = teamsBlueprint();
  assert.equal(validateTeamsBlueprint(valid).templates.pipeline!.bounds!.maxMembers, 3);
  assert.throws(() => validateTeamsBlueprint({ ...valid, extra: true }), { code: 'INVALID_REQUEST' });
  assert.throws(() => validateTeamsBlueprint({ ...valid, version: 2 }), { code: 'INVALID_REQUEST' });
  assert.throws(() => validateTeamsBlueprint({ ...valid, templates: {} }), { code: 'INVALID_REQUEST' });
  const defaults = teamsBlueprint(); delete (defaults as Record<string, unknown>).caps;
  assert.deepEqual(validateTeamsBlueprint(defaults).caps, {
    maxTeams: 64, maxMembersPerTeam: 16, maxActiveAssignments: 64,
    maxTeamsPerOwner: 4, maxClaimsPerAssignment: 8, meshMaxRounds: 3,
  });
  const example = JSON.parse(readFileSync(new URL('../examples/02-engineering-workflow/config.json', import.meta.url), 'utf8'));
  const { projectId, limits: _limits, ...compact } = example;
  const expanded = expandProfile(validateProfile(compact), projectId, resolve(import.meta.dirname, '..'));
  assert.equal(expanded.teams!.templates.squad!.bounds!.maxMembers, 8);
});

test('inheritance is delta-only, depth-limited and cannot weaken owner bounds', () => {
  const deep = teamsBlueprint();
  deep.templates.base = {
    memberSlots: [{ role: 'worker', count: 1 }],
    topology: { mode: 'relay' }, bounds: { minMembers: 1, maxMembers: 1, maxConcurrentAssignments: 1 },
    acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'owner' },
  } as never;
  deep.templates.level2 = { extends: 'base' } as never;
  deep.templates.level3 = { extends: 'level2' } as never;
  deep.templates.level4 = { extends: 'level3' } as never;
  assert.throws(() => validateTeamsBlueprint(deep), { code: 'INVALID_REQUEST' });
  delete (deep.templates as Record<string, unknown>).level4;
  assert.ok(validateTeamsBlueprint(deep).templates.level3);
  const wide = teamsBlueprint();
  wide.templates.child = { extends: 'pipeline', bounds: { maxMembers: 9 } } as never;
  assert.throws(() => validateTeamsBlueprint(wide), { code: 'INVALID_REQUEST' });
  const narrow = teamsBlueprint();
  narrow.templates.child = { extends: 'pipeline', bounds: { minMembers: 1 } } as never;
  assert.throws(() => validateTeamsBlueprint(narrow), { code: 'INVALID_REQUEST' });
  const weakened = teamsBlueprint();
  weakened.templates.child = { extends: 'pipeline', retirePolicy: { mode: 'idle' } } as never;
  assert.throws(() => validateTeamsBlueprint(weakened), { code: 'INVALID_REQUEST' });
});

test('dispatchable task kinds and topology closure are validated before use', () => {
  const wrongKind = teamsBlueprint();
  wrongKind.taskKinds.other = { template: 'pipeline' } as never;
  assert.throws(() => validateTeamsBlueprint(wrongKind), { code: 'INVALID_REQUEST' });
  const openMesh = teamsBlueprint();
  openMesh.templates.mesh.topology = { mode: 'mesh' } as never;
  assert.throws(() => validateTeamsBlueprint(openMesh), { code: 'INVALID_REQUEST' });
  const tooManyRounds = teamsBlueprint();
  tooManyRounds.templates.mesh.topology = { mode: 'mesh', rounds: 2, convergerRole: 'lead' } as never;
  tooManyRounds.caps.meshMaxRounds = 1;
  assert.throws(() => validateTeamsBlueprint(tooManyRounds), { code: 'INVALID_REQUEST' });
  const unknownPermissionTemplate = teamsBlueprint();
  unknownPermissionTemplate.permissions.owner.compose!.templates.push('missing');
  assert.throws(() => validateTeamsBlueprint(unknownPermissionTemplate), { code: 'INVALID_REQUEST' });
});

test('teamsBlueprint digest is stored, checked on reads and never silently adopted after activation', t => {
  const f = fixture(t);
  f.manifest.roles.lead = { sendTo: [] };
  f.manifest.agents.push({ id: 'lead1', role: 'lead', team: 'main' });
  f.setTeams(teamsBlueprint());
  const store = f.open(), binding = store.bind('human', 'h');
  const before = OrgStatusSchema.parse(store.execute(binding, { op: 'org.status' }));
  assert.equal(before.blueprintDigest, teamsBlueprintDigest(validateTeamsBlueprint(teamsBlueprint())));
  assert.equal(store.execute(binding, { op: 'org.teams.config' }).ok, true);
  const changed = teamsBlueprint();
  changed.taskKinds.implement = { template: 'pipeline', plannerHint: 'changed' };
  f.setTeams(changed);
  assert.throws(() => store.execute(binding, { op: 'org.status' }), { code: 'STALE_POLICY' });
  store.close();
  assert.throws(f.open, { code: 'STALE_POLICY' });
});

test('an absent teamsBlueprint keeps communication usable and organization mutations closed', t => {
  const f = fixture(t), store = f.open(), binding = store.bind('human', 'h');
  const status = OrgStatusSchema.parse(store.execute(binding, { op: 'org.status' }));
  assert.equal(status.blueprintDigest, null);
  assert.throws(() => store.execute(binding, { op: 'org.teams.config' }), { code: 'DENIED' });
  assert.throws(() => store.execute(binding, { op: 'task.create', requestId: 'no-teamsBlueprint',
    feature: 'f', kind: 'implement', body: 'x' }), { code: 'DENIED' });
  assert.throws(() => store.execute(binding, { op: 'org.teams', limit: 0 }));
});

test('h Hub converger must be able to assign, and no other member role may also assign', () => {
  const invalid = teamsBlueprint();
  invalid.templates.hub = {
    memberSlots: [{ role: 'lead', count: 1 }, { role: 'worker', count: 1 }],
    topology: { mode: 'hub', convergerRole: 'worker' },
    bounds: { minMembers: 1, maxMembers: 2, maxConcurrentAssignments: 1 },
    acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'owner' },
  };
  assert.throws(() => validateTeamsBlueprint(invalid), { code: 'INVALID_REQUEST',
    message: /Hub converger role worker must have mayAssign=true/ });


});
