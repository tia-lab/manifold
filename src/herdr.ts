import { execFileSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { LaunchError, ManifoldError, requireThat } from './errors.ts';
import { LaunchProfileSchema, LaunchProfilesSchema } from './types/org.ts';
import type { Blueprint, LaunchInput, LaunchObservation, LaunchProfile, Launcher } from './types/org.ts';

// The strict owner-approved profile schema lives with the shared org types so the
// blueprint can validate it without importing this runtime module.
export { LaunchProfileSchema, LaunchProfilesSchema };

export function validateLaunchProfiles(root: string, blueprint: Blueprint): void {
  for (const [id, profile] of Object.entries(blueprint.launchProfiles ?? {})) {
    let cwd: string;
    try {
      cwd = realpathSync(profile.cwd);
      requireThat(statSync(cwd).isDirectory(), 'INVALID_REQUEST',
        'Launch profile ' + id + ' cwd must be a directory.');
    } catch (error) {
      if (error instanceof ManifoldError) throw error;
      throw new ManifoldError('INVALID_REQUEST', 'Launch profile ' + id + ' cwd is not readable.');
    }
    const rel = relative(root, cwd);
    requireThat(rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)), 'INVALID_REQUEST',
      'Launch profile ' + id + ' cwd is outside the canonical project.');
  }
}

// Pure command construction: tests can verify the Herdr surface without spawning.
export function launchCommand(name: string, profile: LaunchProfile): string[] {
  return ['agent', 'start', name, '--kind', profile.kind, '--pane', profile.pane,
    '--timeout', String(profile.timeoutMs), '--', '--model', profile.model, ...profile.arguments];
}

function runHerdr(args: string[], timeout: number, uncertainOnFailure: boolean): unknown {
  try {
    const output = execFileSync('herdr', args, {
      encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'],
    });
    try { return JSON.parse(output); }
    catch { throw new LaunchError('Herdr returned unparseable output.', uncertainOnFailure); }
  } catch (error) {
    if (error instanceof LaunchError) throw error;
    const failure = error as { code?: string; signal?: string; stdout?: string; stderr?: string };
    if (failure.code === 'ENOENT') throw new LaunchError('Herdr CLI is not installed.', false);
    const text = String(failure.stdout ?? '') + String(failure.stderr ?? '');
    // Herdr keeps the name available after agent_not_ready: the session exists but
    // is not interactive yet. Treat it as an observation, never as a licence to retry.
    if (uncertainOnFailure && /agent_not_ready/.test(text)) return { result: { type: 'agent_not_ready' } };
    const timedOut = Boolean(failure.signal) || /ETIMEDOUT|SIGTERM/i.test(String(failure.code ?? '') + text);
    throw new LaunchError('Herdr command failed' + (uncertainOnFailure && timedOut
      ? ' with an uncertain launch outcome.' : ' before any launch.'), uncertainOnFailure && timedOut);
  }
}

function agentIdentity(output: unknown, fallback: { name: string; pane: string }): LaunchObservation {
  const envelope = output as { result?: Record<string, unknown> } | undefined;
  const result = (envelope?.result ?? envelope) as Record<string, unknown> | undefined;
  if (result?.type === 'agent_not_ready') return { ...fallback, status: 'not_ready' };
  const started = result?.agent_started as { agent?: Record<string, unknown> } | undefined;
  const agent = (result?.agent ?? started?.agent) as Record<string, unknown> | undefined;
  const observed = {
    name: typeof agent?.name === 'string' ? agent.name : fallback.name,
    pane: typeof agent?.pane_id === 'string' ? agent.pane_id : fallback.pane,
    status: typeof agent?.agent_status === 'string' ? agent.agent_status : 'unknown',
  };
  if (!agent || !observed.name || !observed.pane) {
    throw new LaunchError('Herdr did not return a launched agent identity.', true);
  }
  return observed;
}

function herdrLaunch(input: LaunchInput): LaunchObservation {
  const profile = input.profile;
  let cwd: string;
  try { cwd = realpathSync(profile.cwd); }
  catch { throw new LaunchError('Launch profile cwd is not readable.', false); }
  const paneOutput = runHerdr(['pane', 'get', profile.pane], 5000, false) as
    { result?: { pane?: Record<string, unknown> } } | undefined;
  const pane = paneOutput?.result?.pane;
  if (!pane) throw new LaunchError('Herdr did not return the launch pane.', false);
  if (pane.agent) throw new LaunchError('Launch pane already hosts an agent.', false);
  const rawPaneCwd = String(pane.foreground_cwd ?? pane.cwd ?? '');
  let paneCwd = rawPaneCwd;
  try { paneCwd = realpathSync(rawPaneCwd); } catch { /* retain the reported path */ }
  if (paneCwd !== cwd) throw new LaunchError(
    'Launch pane cwd does not match the approved launch profile.', false);
  const output = runHerdr(launchCommand(input.name, profile), profile.timeoutMs + 5000, true);
  return agentIdentity(output, { name: input.name, pane: profile.pane });
}

export function createHerdrLauncher(): Launcher {
  return { launch: herdrLaunch };
}
