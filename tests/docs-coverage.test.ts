import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RequestSchema } from '../src/types/protocol.ts';
import { loadActiveConfiguration } from '../src/loader/index.ts';

const repo = join(import.meta.dirname, '..');
const usage = readFileSync(join(repo, 'USAGE.md'), 'utf8');
const skill = readFileSync(join(repo, 'skills/manifold/SKILL.md'), 'utf8');
const ops: string[] = ((RequestSchema as any)._def?.options ?? (RequestSchema as any).options ?? [])
  .map((option: any) => String(option?.shape?.op?.value ?? '')).filter(Boolean);

test('every protocol op is documented in USAGE and in the skill', () => {
  assert.ok(ops.length >= 25, 'ops parsed: ' + ops.length);
  const missingUsage = ops.filter(op => !usage.includes(op));
  const missingSkill = ops.filter(op => !skill.includes(op));
  assert.deepEqual(missingUsage, [], 'USAGE is missing ops');
  assert.deepEqual(missingSkill, [], 'the skill is missing ops');
});

test('the minimal project example is valid and complete', () => {
  const example = JSON.parse(readFileSync(join(repo, 'examples/project.example.json'), 'utf8'));
  assert.deepEqual(Object.keys(example).sort(),
    ['agents', 'connection', 'format', 'humanFacingRole', 'limits', 'projectId', 'roles', 'teamIds']);
  const root = mkdtempSync(join(tmpdir(), 'manifold-example-'));
  try {
    mkdirSync(join(root, '.pi/manifold'), { recursive: true });
    copyFileSync(join(repo, 'examples/project.example.json'), join(root, '.pi/manifold/project.json'));
    const loaded = loadActiveConfiguration(root);
    assert.equal(loaded.mode, 'inline');
    assert.equal(loaded.manifest.agents.length, 1);
    assert.equal(loaded.manifest.humanFacingRole, example.humanFacingRole);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
