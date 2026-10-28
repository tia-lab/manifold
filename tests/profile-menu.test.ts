import test from 'node:test';
import assert from 'node:assert/strict';
import { openProfileMenu } from '../src/tui/profile.ts';
import type { ProfileRunner } from '../src/tui/profile.ts';

const status = { ok: true, command: 'status', mode: 'profile', active: 'eng',
  profiles: { eng: {}, other: {} }, journal: { present: false } } as const;

function runner(calls: string[]): ProfileRunner {
  return async (args, _ctx, options) => {
    calls.push(args);
    if (args === 'status') return status as any;
    assert.equal(options?.notify, false);
    return { ok: true, command: args.split(/\s+/)[0] } as any;
  };
}

test('profile submenu lists profiles, switches with confirmation and returns', async () => {
  const calls: string[] = [];
  const notices: string[] = [];
  const selections = ['Switch active profile…', 'Back'];
  const ctx = {
    ui: {
      select: async (title: string, options: string[]) => {
        if (title.startsWith('Switch active profile')) return 'other';
        if (!title.startsWith('Profiles ·')) return 'Back';
        const next = selections.shift();
        assert.ok(next, 'unexpected select ' + title + ': ' + options.join(', '));
        return next;
      },
      confirm: async () => true,
      notify: (text: string) => { notices.push(text); },
      input: async () => undefined,
    },
  } as any;
  await openProfileMenu(ctx, runner(calls));
  assert.deepEqual(calls, ['status', 'switch other', 'status']);
  assert.ok(notices.some(text => text.includes('Profile command completed: switch')));
});

test('profile submenu status is readable and Back exits without mutation', async () => {
  const calls: string[] = [];
  let title = '';
  let menu = 0;
  const ctx = {
    ui: {
      select: async (screen: string) => {
        if (screen.startsWith('Profiles ·')) return ++menu === 1 ? 'Status' : 'Back';
        title = screen;
        return 'Back';
      },
      confirm: async () => true,
      notify: () => {},
      input: async () => undefined,
    },
  } as any;
  await openProfileMenu(ctx, runner(calls));
  assert.match(title, /Profile status/);
  assert.match(title, /Active: eng/);
  assert.match(title, /eng, other/);
  assert.deepEqual(calls, ['status', 'status']);
});
