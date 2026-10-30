import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { LaunchError, ManifoldError, requireThat } from './errors.ts';
import { resolveWorkspaceRoots, safeWorkspacePath } from './policy.ts';
import type { WorkspaceRoots } from './policy.ts';
import { readWorkspaceBlock } from './storage/launch.ts';
import { LaunchProfileSchema, LaunchProfilesSchema } from './types/org.ts';
import type {
  TeamsBlueprint, LaunchInput, LaunchObservation, LaunchProfile, Launcher, PaneProvider, SessionTerminator,
} from './types/org.ts';
import { planPane } from './panes.ts';
import type { TabSnapshot } from './panes.ts';

// The strict owner-approved profile schema lives with the shared org types so the
// blueprint can validate it without importing this runtime module.
export { LaunchProfileSchema, LaunchProfilesSchema };

export function validateLaunchProfiles(root: string, teamsBlueprint: TeamsBlueprint,
  roots?: WorkspaceRoots): void {
  // Resolve declared roots lazily: a profile without a named root keeps today's
  // single-root path and never reads the workspace block.
  let resolved: WorkspaceRoots | undefined;
  const workspaceRoots = (): WorkspaceRoots =>
    (resolved ??= roots ?? resolveWorkspaceRoots({ root, workspace: readWorkspaceBlock(root) }));
  for (const [id, profile] of Object.entries(teamsBlueprint.launchProfiles ?? {})) {
    let cwd: string;
    try {
      cwd = realpathSync(profile.cwd);
      requireThat(statSync(cwd).isDirectory(), 'INVALID_REQUEST',
        'Launch profile ' + id + ' cwd must be a directory.');
    } catch (error) {
      if (error instanceof ManifoldError) throw error;
      throw new ManifoldError('INVALID_REQUEST', 'Launch profile ' + id + ' cwd is not readable.');
    }
    if (profile.root === undefined) {
      const rel = relative(root, cwd);
      requireThat(rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)), 'INVALID_REQUEST',
        'Launch profile ' + id + ' cwd is outside the canonical project.');
      continue;
    }
    // A root-scoped profile launches inside its named root. Expansion leaves cwd at
    // the primary root (the portable cwd is "."), so that placeholder and a path
    // already contained by the named root are the only accepted forms.
    requireThat(workspaceRoots().roots.get(profile.root), 'INVALID_REQUEST',
      'Launch profile ' + id + ' names an undeclared workspace root: ' + profile.root + '.');
    if (relative(root, cwd) === '') continue;
    safeWorkspacePath(workspaceRoots(), profile.root, cwd);
  }
}

export interface LaunchIdentity {
  agent: string;
  root: string;
}
const AGENT_ID = /^[A-Za-z0-9_.-]{1,64}$/;
const TAB_ID = /^[A-Za-z0-9]+:t[A-Za-z0-9]+$/;

// A launched Pi must bind to this project: one agent identity, one canonical root
// and one session directory per agent. Identity never comes from peer text and a
// profile argument can never override it (enforced in LaunchProfileSchema).
export function sessionDir(root: string, agent: string): string {
  return join(root, '.pi', 'manifold', 'sessions', agent);
}
function assertIdentity(identity: LaunchIdentity): void {
  if (!AGENT_ID.test(identity.agent) || !identity.root.startsWith('/') || /\s/.test(identity.root))
    throw new LaunchError('Launch identity requires a declared agent and a canonical project root.', false);
}

// Pure command construction: tests can verify the Herdr surface without spawning.
// The pane is explicit: a pinned profile pane, or one provisioned for this launch.
// Identity flags precede the owner-approved profile arguments.
export function launchCommand(name: string, profile: LaunchProfile, pane: string,
  identity: LaunchIdentity): string[] {
  assertIdentity(identity);
  return ['agent', 'start', name, '--kind', profile.kind, '--pane', pane,
    '--timeout', String(profile.timeoutMs), '--', '--model', profile.model,
    '--manifold-agent', identity.agent, '--manifold-root', identity.root,
    '--session-dir', sessionDir(identity.root, identity.agent), ...profile.arguments];
}

// Parsed Herdr CLI envelope (`herdr ...` prints {"id":...,"result":{...}}).
type HerdrOutput = { result?: Record<string, unknown> } | undefined;
type HerdrRunner = (args: string[]) => HerdrOutput;
interface SpawnedChild { on(event: 'error', listener: (error: Error) => void): void; unref(): void }
type HerdrSpawn = (command: string, args: string[], options: { detached: boolean; stdio: 'ignore' }) => SpawnedChild;

function runHerdr(args: string[], timeout: number, uncertainOnFailure: boolean): HerdrOutput {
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
    const timedOut = Boolean(failure.signal) ||
      /ETIMEDOUT|SIGTERM|timed out waiting for agent startup/i.test(String(failure.code ?? '') + text);
    const detail = text.replace(/\s+/g, ' ').trim().slice(0, 300);
    throw new LaunchError('Herdr command failed' + (detail ? ': ' + detail : '') + (uncertainOnFailure && timedOut
      ? ' (uncertain launch outcome)' : ' before any launch.'), uncertainOnFailure && timedOut);
  }
}

function observeHerdr(input: LaunchInput, run: HerdrRunner): LaunchObservation | undefined {
  const output = run(['agent', 'list']);
  const result = (output?.result ?? output) as Record<string, unknown> | undefined;
  const agents = result?.agents;
  if (!Array.isArray(agents)) throw new LaunchError('Herdr agent list returned no agents.', false);
  const match = agents.find(row => {
    if (!row || typeof row !== 'object') return false;
    const agent = row as Record<string, unknown>;
    return agent.name === input.name && agent.pane_id === input.pane;
  }) as Record<string, unknown> | undefined;
  if (!match) return undefined;
  return { name: input.name, pane: String(input.pane),
    status: typeof match.agent_status === 'string' ? match.agent_status : 'observed' };
}

function herdrLaunch(input: LaunchInput, run: HerdrRunner, spawnProcess: HerdrSpawn): LaunchObservation {
  const profile = input.profile;
  const paneId = input.pane ?? profile.pane;
  if (!paneId) throw new LaunchError('Launch profile has no pane and none was provisioned.', false);
  let cwd: string;
  try { cwd = realpathSync(profile.cwd); }
  catch { throw new LaunchError('Launch profile cwd is not readable.', false); }
  const paneOutput = run(['pane', 'get', paneId]) as
    { result?: { pane?: Record<string, unknown> } } | undefined;
  const pane = paneOutput?.result?.pane;
  if (!pane) throw new LaunchError('Herdr did not return the launch pane.', false);
  if (pane.agent) throw new LaunchError('Launch pane already hosts an agent.', false);
  const rawPaneCwd = String(pane.foreground_cwd ?? pane.cwd ?? '');
  let paneCwd = rawPaneCwd;
  try { paneCwd = realpathSync(rawPaneCwd); } catch { /* retain the reported path */ }
  if (paneCwd !== cwd) throw new LaunchError(
    'Launch pane cwd does not match the approved launch profile.', false);
  try { mkdirSync(sessionDir(input.root, input.agent), { recursive: true, mode: 0o700 }); }
  catch { throw new LaunchError('Per-agent session directory is not writable.', false); }
  const identity = { agent: input.agent, root: input.root };
  let child: SpawnedChild;
  try {
    child = spawnProcess('herdr', launchCommand(input.name, profile, paneId, identity),
      { detached: true, stdio: 'ignore' });
  } catch {
    throw new LaunchError('Herdr launch could not be started.', false);
  }
  // A detached child owns the Herdr launch; the tool call never waits for its
  // 125-second profile timeout. The launch pump observes the exact pane/name.
  child.on('error', () => { /* The pump records failure after the profile deadline. */ });
  child.unref();
  return { name: input.name, pane: paneId, status: 'launching' };
}

export function createHerdrLauncher(options?: { run?: HerdrRunner; spawn?: HerdrSpawn }): Launcher {
  const run = options?.run ?? ((args: string[]) => runHerdr(args, 5000, false));
  const spawnProcess = options?.spawn ?? (spawn as HerdrSpawn);
  return {
    launch: input => herdrLaunch(input, run, spawnProcess),
    observe: input => observeHerdr(input, run),
  };
}

// --- Slice 3e pane provisioning -------------------------------------------------
// One free pane per call: reuse a free pane in the label series, split inside the
// 2x2 cap, else create the next tab of the series (label, label-1, label-2 ...).
const PANE_ID = /^[A-Za-z0-9]+:p[A-Za-z0-9]+$/;

function herdrResult(output: HerdrOutput): Record<string, unknown> | undefined {
  const envelope = output as { result?: unknown } | undefined;
  const result = envelope?.result ?? envelope;
  return result && typeof result === 'object' ? result as Record<string, unknown> : undefined;
}
function herdrList(output: HerdrOutput, key: 'tabs' | 'panes', command: string): Array<Record<string, unknown>> {
  const value = herdrResult(output)?.[key];
  if (!Array.isArray(value)) throw new LaunchError('Herdr ' + command + ' returned no ' + key + '.', false);
  return value.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object');
}
function paneSnapshot(run: HerdrRunner, workspace: string): TabSnapshot[] {
  const tabs = herdrList(run(['tab', 'list', '--workspace', workspace]), 'tabs', 'tab list');
  const panes = herdrList(run(['pane', 'list', '--workspace', workspace]), 'panes', 'pane list');
  return tabs.filter(tab => String(tab.tab_id).startsWith(workspace + ':t')).map(tab => ({
    tabId: String(tab.tab_id),
    label: String(tab.label ?? ''),
    panes: panes.filter(pane => pane.tab_id === tab.tab_id).map(pane => ({
      pane: String(pane.pane_id), agent: typeof pane.agent === 'string' ? pane.agent : null,
    })),
  }));
}
function createdTab(output: HerdrOutput): string {
  const tab = herdrResult(output)?.tab as { tab_id?: unknown } | undefined;
  return typeof tab?.tab_id === 'string' ? tab.tab_id : '';
}
function provisionedPane(output: HerdrOutput): string {
  const result = herdrResult(output);
  const candidates = [result?.pane, result?.root_pane, ...(Array.isArray(result?.panes) ? result.panes : [])];
  const pane = candidates.map(candidate => (candidate as { pane_id?: unknown } | undefined)?.pane_id)
    .find(value => typeof value === 'string' && PANE_ID.test(value));
  if (typeof pane !== 'string') throw new LaunchError('Herdr did not report the provisioned pane.', false);
  return pane;
}
// Provisioning precedes `agent start`, so any failure is definite (nothing was
// started) and the launch row must never be retried blindly.
export function createHerdrPaneProvider(run: HerdrRunner = args => runHerdr(args, 15000, false),
  workspace = process.env.HERDR_WORKSPACE_ID): PaneProvider {
  const claimed = new Set<string>();
  // Capture the caller workspace, never another client's current UI focus.
  const selectedWorkspace = () => {
    if (!workspace || !/^[A-Za-z0-9]+$/.test(workspace))
      throw new LaunchError('Explicit Herdr caller workspace is required; refusing focused-workspace fallback.', false);
    return workspace;
  };
  return {
    renameTab(tabId, label) {
      const target = selectedWorkspace();
      if (!TAB_ID.test(tabId) || !tabId.startsWith(target + ':t') || !label || label.length > 256)
        throw new LaunchError('Invalid tab relabel target or foreign workspace.', false);
      run(['tab', 'rename', tabId, label]);
    },
    provide(_teamId, label, options) {
      const target = selectedWorkspace();
      const tabs = paneSnapshot(run, target);
      const plan = planPane(tabs, label, { ...options, exclude: claimed });
      if (plan.action === 'reuse') {
        const owner = tabs.find(tab => tab.panes.some(slot => slot.pane === plan.pane));
        claimed.add(plan.pane);
        return { pane: plan.pane, tab: owner ? owner.tabId : '' };
      }
      const cwd = options?.cwd ? ['--cwd', options.cwd] : [];
      // Non-secret host variables only (the manifest server reference). Never
      // pass credentials through a command line.
      const env = Object.entries(options?.env ?? {}).flatMap(([key, value]) => ['--env', key + '=' + value]);
      const output = plan.action === 'create'
        ? run(['tab', 'create', '--workspace', target, '--label', plan.label, '--no-focus', ...cwd, ...env])
        : run(['pane', 'split', plan.pane, '--direction', plan.direction, '--no-focus', ...cwd, ...env]);
      const pane = provisionedPane(output);
      const tab = plan.action === 'create' ? createdTab(output) : plan.tabId;
      if (!pane.startsWith(target + ':p') || !tab.startsWith(target + ':t'))
        throw new LaunchError('Herdr provisioned outside the selected workspace; refusing agent launch.', false);
      claimed.add(pane);
      return { pane, tab };
    },
  };
}

// Slice 3f: real termination of the panes/tabs this project provisioned. Panes are
// closed before their tab so an emptied tab can be closed without racing its panes.
export function createHerdrTerminator(run: HerdrRunner = args => runHerdr(args, 15000, false)): SessionTerminator {
  return {
    close(target) {
      for (const pane of target.panes) {
        if (!PANE_ID.test(pane)) throw new LaunchError('Refusing to close an unrecognised pane id.', false);
        run(['pane', 'close', pane]);
      }
      for (const tab of target.tabs) {
        if (!TAB_ID.test(tab)) throw new LaunchError('Refusing to close an unrecognised tab id.', false);
        run(['tab', 'close', tab]);
      }
    },
  };
}
