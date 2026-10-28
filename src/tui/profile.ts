import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { ProfileCommandResult } from '../loader/commands/index.ts';
import { safeError } from '../errors.ts';

export type ProfileRunner = (args: string, ctx: ExtensionContext,
  options?: { notify?: boolean }) => Promise<ProfileCommandResult>;

type ProfileMap = Record<string, unknown>;

function profileNames(result: ProfileCommandResult): string[] {
  const profiles = result.profiles;
  return profiles && typeof profiles === 'object' && !Array.isArray(profiles)
    ? Object.keys(profiles as ProfileMap).sort() : [];
}

function statusText(result: ProfileCommandResult): string {
  const names = profileNames(result);
  const mode = String(result.mode ?? 'unknown');
  const active = result.active == null ? 'none' : String(result.active);
  const journal = result.journal && typeof result.journal === 'object'
    ? Boolean((result.journal as { present?: unknown }).present) : false;
  return ['Profile status',
    'Mode: ' + mode,
    'Active: ' + active,
    'Profiles: ' + (names.length ? names.join(', ') : '(none)'),
    'Journal: ' + (journal ? 'present — run Recover' : 'none'),
    'State is read-only; mutations still require no live binding.'].join('\n');
}

async function run(ctx: ExtensionContext, profile: ProfileRunner, args: string): Promise<ProfileCommandResult> {
  const result = await profile(args, ctx, { notify: false });
  ctx.ui.notify('Profile command completed: ' + args.split(/\s+/)[0] + '.', 'info');
  return result;
}

export async function openProfileMenu(ctx: ExtensionContext, profile: ProfileRunner): Promise<void> {
  for (;;) {
    let status: ProfileCommandResult;
    try { status = await profile('status', ctx, { notify: false }); }
    catch (error) { const safe = safeError(error); ctx.ui.notify(safe.code + ': ' + safe.message, 'error'); return; }
    const names = profileNames(status);
    const active = status.active == null ? 'none' : String(status.active);
    const mode = String(status.mode ?? 'unknown');
    const actions = ['Status', 'List profiles',
      'Use profile…', 'Switch active profile…', 'Add profile…',
      'Clone active profile…', 'Update profile…', 'Remove profile…',
      'Recover', 'Garbage collect', 'Back'];
    const choice = await ctx.ui.select('Profiles · ' + mode + ' · active ' + active + '\n' +
      (names.length ? names.length + ' profiles: ' + names.join(', ') : 'No catalog profiles'), actions);
    if (!choice || choice === 'Back') return;
    try {
      if (choice === 'Status') {
        await ctx.ui.select(statusText(status), ['Back']);
        continue;
      }
      if (choice === 'List profiles') {
        await ctx.ui.select('Profiles · read-only', names.length ? names : ['No catalog profiles']);
        continue;
      }
      if (choice === 'Use profile…') {
        if (!names.length) { ctx.ui.notify('No catalog profiles are available.', 'info'); continue; }
        const name = await ctx.ui.select('Use profile', names);
        if (name) await run(ctx, profile, 'use ' + name);
        continue;
      }
      if (choice === 'Switch active profile…') {
        if (!names.length) { ctx.ui.notify('No catalog profiles are available.', 'info'); continue; }
        const name = await ctx.ui.select('Switch active profile', names);
        if (name && await ctx.ui.confirm('Switch to ' + name + '?', 'The active profile changes at the operator boundary.'))
          await run(ctx, profile, 'switch ' + name);
        continue;
      }
      if (choice === 'Add profile…') {
        const name = (await ctx.ui.input('Profile name', ''))?.trim();
        if (!name) continue;
        const source = (await ctx.ui.input('Source', 'git:'))?.trim();
        if (!source) continue;
        const version = (await ctx.ui.input('Version', 'v1'))?.trim();
        if (!version) continue;
        await run(ctx, profile, 'add ' + name + ' ' + source + ' ' + version);
        continue;
      }
      if (choice === 'Clone active profile…') {
        if (active === 'none') { ctx.ui.notify('No active profile to clone.', 'info'); continue; }
        const name = (await ctx.ui.input('Clone as', active + '-copy'))?.trim();
        if (name) await run(ctx, profile, 'clone ' + name);
        continue;
      }
      if (choice === 'Update profile…') {
        if (!names.length) { ctx.ui.notify('No catalog profiles are available.', 'info'); continue; }
        const name = await ctx.ui.select('Update profile', names);
        if (!name) continue;
        const version = (await ctx.ui.input('Version (blank keeps current)', ''))?.trim();
        await run(ctx, profile, 'update ' + name + (version ? ' ' + version : ''));
        continue;
      }
      if (choice === 'Remove profile…') {
        if (!names.length) { ctx.ui.notify('No catalog profiles are available.', 'info'); continue; }
        const name = await ctx.ui.select('Remove profile', names);
        if (name && await ctx.ui.confirm('Remove ' + name + '?', 'The profile is removed from the catalog; clone bytes are archived.'))
          await run(ctx, profile, 'remove ' + name);
        continue;
      }
      if (choice === 'Recover') {
        if (await ctx.ui.confirm('Recover profile journal?', 'Converges an interrupted profile operation; safe when a journal exists.'))
          await run(ctx, profile, 'recover');
        continue;
      }
      if (choice === 'Garbage collect') {
        if (await ctx.ui.confirm('Garbage-collect profiles?', 'Removes unreferenced cache material under the operator lock.'))
          await run(ctx, profile, 'gc');
      }
    } catch (error) {
      const safe = safeError(error);
      ctx.ui.notify(safe.code + ': ' + safe.message, 'error');
    }
  }
}
