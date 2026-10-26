import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { blueprintDigest, loadBlueprint, validateBlueprint } from '../src/blueprint.ts';
import { OrgStatusSchema } from '../src/types/protocol.ts';
import { fixture } from './helpers.ts';

function blueprint(): any {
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
      owner: { mayAssign: true, mayDispatch: true, mayCreateTeam: ['pipeline', 'mesh'],
        mayScaleTeam: true, mayRetireTeam: true, mayProposeTemplate: true },
      lead: { mayAssign: true, mayDispatch: false, mayCreateTeam: [], mayScaleTeam: false,
        mayRetireTeam: false, mayProposeTemplate: false },
    },
  };
}
function write(root: string, value: unknown) {
  writeFileSync(join(root, '.pi/manifold/teams.json'), JSON.stringify(value));
}

test('blueprint is strict, versioned, bounded and defaults caps fail-closed', () => {
  const valid = blueprint();
  assert.equal(validateBlueprint(valid).templates.pipeline!.bounds!.maxMembers, 3);
  assert.throws(() => validateBlueprint({ ...valid, extra: true }), { code: 'INVALID_REQUEST' });
  assert.throws(() => validateBlueprint({ ...valid, version: 2 }), { code: 'INVALID_REQUEST' });
  assert.throws(() => validateBlueprint({ ...valid, templates: {} }), { code: 'INVALID_REQUEST' });
  const defaults = blueprint(); delete (defaults as Record<string, unknown>).caps;
  assert.deepEqual(validateBlueprint(defaults).caps, {
    maxTeams: 64, maxMembersPerTeam: 16, maxActiveAssignments: 64,
    maxClaimsPerAssignment: 8, meshMaxRounds: 3,
  });
  const example = JSON.parse(readFileSync(new URL('../examples/communication.teams.json', import.meta.url), 'utf8'));
  assert.equal(validateBlueprint(example).version, 1);
});

test('inheritance is delta-only, depth-limited and cannot weaken owner bounds', () => {
  const deep = blueprint();
  deep.templates.base = {
    memberSlots: [{ role: 'worker', count: 1 }],
    topology: { mode: 'relay' }, bounds: { minMembers: 1, maxMembers: 1, maxConcurrentAssignments: 1 },
    acceptedTaskKinds: ['implement'], retirePolicy: { mode: 'owner' },
  } as never;
  deep.templates.level2 = { extends: 'base' } as never;
  deep.templates.level3 = { extends: 'level2' } as never;
  deep.templates.level4 = { extends: 'level3' } as never;
  assert.throws(() => validateBlueprint(deep), { code: 'INVALID_REQUEST' });
  delete (deep.templates as Record<string, unknown>).level4;
  assert.ok(validateBlueprint(deep).templates.level3);
  const wide = blueprint();
  wide.templates.child = { extends: 'pipeline', bounds: { maxMembers: 9 } } as never;
  assert.throws(() => validateBlueprint(wide), { code: 'INVALID_REQUEST' });
  const narrow = blueprint();
  narrow.templates.child = { extends: 'pipeline', bounds: { minMembers: 1 } } as never;
  assert.throws(() => validateBlueprint(narrow), { code: 'INVALID_REQUEST' });
  const weakened = blueprint();
  weakened.templates.child = { extends: 'pipeline', retirePolicy: { mode: 'idle' } } as never;
  assert.throws(() => validateBlueprint(weakened), { code: 'INVALID_REQUEST' });
});

test('dispatchable task kinds and topology closure are validated before use', () => {
  const wrongKind = blueprint();
  wrongKind.taskKinds.other = { template: 'pipeline' } as never;
  assert.throws(() => validateBlueprint(wrongKind), { code: 'INVALID_REQUEST' });
  const openMesh = blueprint();
  openMesh.templates.mesh.topology = { mode: 'mesh' } as never;
  assert.throws(() => validateBlueprint(openMesh), { code: 'INVALID_REQUEST' });
  const tooManyRounds = blueprint();
  tooManyRounds.templates.mesh.topology = { mode: 'mesh', rounds: 2, convergerRole: 'lead' } as never;
  tooManyRounds.caps.meshMaxRounds = 1;
  assert.throws(() => validateBlueprint(tooManyRounds), { code: 'INVALID_REQUEST' });
  const unknownPermissionTemplate = blueprint();
  unknownPermissionTemplate.permissions.owner.mayCreateTeam.push('missing');
  assert.throws(() => validateBlueprint(unknownPermissionTemplate), { code: 'INVALID_REQUEST' });
});

test('blueprint digest is stored, checked on reads and never silently adopted after activation', t => {
  const f = fixture(t);
  f.manifest.roles.lead = { sendTo: [] };
  f.manifest.agents.push({ id: 'lead1', role: 'lead', team: 'main' });
  f.manifest.teams = true; f.save();
  write(f.root, blueprint());
  const store = f.open(), binding = store.bind('human', 'h');
  const before = OrgStatusSchema.parse(store.execute(binding, { op: 'org.status' }));
  assert.equal(before.blueprintDigest, blueprintDigest(loadBlueprint(f.root, true)));
  assert.equal(store.execute(binding, { op: 'org.blueprint' }).ok, true);
  const changed = blueprint();
  changed.taskKinds.implement = { template: 'pipeline', plannerHint: 'changed' };
  write(f.root, changed);
  assert.throws(() => store.execute(binding, { op: 'org.status' }), { code: 'STALE_POLICY' });
  store.close();
  assert.throws(f.open, { code: 'STALE_POLICY' });
});

test('an absent blueprint keeps communication usable and organization mutations closed', t => {
  const f = fixture(t), store = f.open(), binding = store.bind('human', 'h');
  const status = OrgStatusSchema.parse(store.execute(binding, { op: 'org.status' }));
  assert.equal(status.blueprintDigest, null);
  assert.throws(() => store.execute(binding, { op: 'org.blueprint' }), { code: 'DENIED' });
  assert.throws(() => store.execute(binding, { op: 'task.create', requestId: 'no-blueprint',
    feature: 'f', kind: 'implement', body: 'x' }), { code: 'DENIED' });
  assert.throws(() => store.execute(binding, { op: 'org.teams', limit: 0 }));
});
