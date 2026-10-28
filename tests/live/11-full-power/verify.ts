import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const here = import.meta.dirname;
const root = join(here, 'root');
const repo = join(root, 'repo');
const issues = join(root, 'issues');
const evidence = join(root, 'evidence');
const results: Array<{ criterion: string; pass: boolean; evidence: string }> = [];
const record = (criterion: string, pass: boolean, detail: string) => results.push({ criterion, pass, evidence: detail });
const dbPath = join(root, '.pi/manifold/state/manifold.sqlite');

function rows(sql: string, ...args: any[]): any[] {
  if (!existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec('PRAGMA query_only=ON');
  try { return db.prepare(sql).all(...args) as any[]; } finally { db.close(); }
}
function scalar(sql: string, ...args: any[]): number {
  const row = rows(sql, ...args)[0];
  return Number(row ? Object.values(row)[0] : 0);
}
function json(name: string): any {
  try { return JSON.parse(readFileSync(join(evidence, name), 'utf8')); } catch { return null; }
}
function finish(): never {
  const pass = results.length > 0 && results.every(result => result.pass);
  writeFileSync(join(here, 'verified.json'), JSON.stringify({ test: '11-full-power', pass, results }, null, 2) + '\n');
  console.log(JSON.stringify({ pass, results }));
  process.exit(pass ? 0 : 1);
}

record('state database exists', existsSync(dbPath), dbPath);
if (!existsSync(dbPath)) finish();

const teams = rows('SELECT id, name, template, created_by FROM teams');
const names = teams.map(team => String(team.name));
for (const expected of ['pm', 'eng-a', 'eng-b', 'observers'])
  record('team created: ' + expected, names.includes(expected), 'teams=' + names.join(','));
record('exactly four teams', teams.length === 4, 'count=' + teams.length);

const members = new Map(rows('SELECT t.name AS name, COUNT(m.agent) AS n FROM teams t LEFT JOIN team_members m ON m.team=t.id AND m.left_at IS NULL GROUP BY t.id')
  .map(row => [String(row.name), Number(row.n)]));
record('pm team has lead + two PMs', (members.get('pm') ?? 0) >= 3, 'members=' + (members.get('pm') ?? 0));
record('eng-a loaded to six', (members.get('eng-a') ?? 0) >= 6, 'members=' + (members.get('eng-a') ?? 0));
record('eng-b loaded to six', (members.get('eng-b') ?? 0) >= 6, 'members=' + (members.get('eng-b') ?? 0));
record('observers team has lead + four', (members.get('observers') ?? 0) >= 5, 'members=' + (members.get('observers') ?? 0));

const owner = (team: string) => String(teams.find(row => row.name === team)?.created_by ?? '');
record('lead owns pm and observers', owner('pm') === 'lead' && owner('observers') === 'lead',
  'pm=' + owner('pm') + ' observers=' + owner('observers'));
record('pm-1 owns eng-a', owner('eng-a') === 'pm-1', 'owner=' + owner('eng-a'));
record('pm-2 owns eng-b', owner('eng-b') === 'pm-2', 'owner=' + owner('eng-b'));

record('all seventeen identities launched', scalar('SELECT COUNT(DISTINCT agent) AS n FROM attempts') >= 17,
  'distinct attempts=' + scalar('SELECT COUNT(DISTINCT agent) AS n FROM attempts'));
record('launches recorded', scalar('SELECT COUNT(*) AS n FROM launches') >= 15,
  'launches=' + scalar('SELECT COUNT(*) AS n FROM launches'));
record('assignments created', scalar('SELECT COUNT(*) AS n FROM assignments') >= 6,
  'assignments=' + scalar('SELECT COUNT(*) AS n FROM assignments'));
record('messages exchanged', scalar('SELECT COUNT(*) AS n FROM messages') >= 10,
  'messages=' + scalar('SELECT COUNT(*) AS n FROM messages'));

const taskKinds = new Map(rows('SELECT kind, COUNT(*) AS n FROM tasks GROUP BY kind')
  .map(row => [String(row.kind), Number(row.n)]));
record('design tasks created', (taskKinds.get('design') ?? 0) >= 2, 'design=' + (taskKinds.get('design') ?? 0));
record('review tasks created', (taskKinds.get('review') ?? 0) >= 2, 'review=' + (taskKinds.get('review') ?? 0));
const assigned = rows('SELECT t.kind AS kind, a.assignee AS assignee FROM assignments a JOIN tasks t ON t.id=a.task');
record('design assigned to each architect',
  assigned.some(row => row.kind === 'design' && row.assignee === 'arch-a') &&
  assigned.some(row => row.kind === 'design' && row.assignee === 'arch-b'),
  JSON.stringify(assigned.filter(row => row.kind === 'design')));
// Attempt-aware: a failed historical review attempt may be replaced. Require the
// latest review per engineering team to reach a completed/finalized review state.
const latestReviews = rows("SELECT tm.name AS team, a.assignee AS assignee, a.state AS state" +
  " FROM assignments a JOIN tasks t ON t.id=a.task JOIN teams tm ON tm.id=a.team" +
  " WHERE t.kind='review' AND a.rowid = (SELECT MAX(a2.rowid) FROM assignments a2" +
  " JOIN tasks t2 ON t2.id=a2.task WHERE a2.team=a.team AND t2.kind='review') ORDER BY tm.name");
record('review work reached completion',
  ['eng-a', 'eng-b'].every(team => latestReviews.some(row => row.team === team &&
    ['completion_sent', 'finalized', 'completed'].includes(String(row.state)))),
  JSON.stringify(latestReviews));
record('review assigned to each reviewer',
  assigned.some(row => row.kind === 'review' && row.assignee === 'rev-a') &&
  assigned.some(row => row.kind === 'review' && row.assignee === 'rev-b'),
  JSON.stringify(assigned.filter(row => row.kind === 'review')));
const roomMessages = rows('SELECT t.name AS team, m.sender AS sender FROM room_messages m' +
  ' JOIN rooms r ON r.id=m.room JOIN teams t ON t.id=r.team');
record('two team rooms created', scalar('SELECT COUNT(*) AS n FROM rooms') >= 2,
  'rooms=' + scalar('SELECT COUNT(*) AS n FROM rooms'));
record('architect design message in each room',
  ['eng-a', 'eng-b'].every(team => roomMessages.some(row =>
    row.team === team && ['arch-a', 'arch-b'].includes(row.sender))) &&
  ['arch-a', 'arch-b'].every(sender => roomMessages.some(row => row.sender === sender)),
  JSON.stringify(roomMessages.map(row => row.team + ':' + row.sender)));
record('reviewer findings in each room',
  ['eng-a', 'eng-b'].every(team => roomMessages.some(row =>
    row.team === team && ['rev-a', 'rev-b'].includes(row.sender))) &&
  ['rev-a', 'rev-b'].every(sender => roomMessages.some(row => row.sender === sender)),
  JSON.stringify(roomMessages.map(row => row.team + ':' + row.sender)));
record('observers have read grants for both rooms',
  scalar("SELECT COUNT(*) AS n FROM room_readers WHERE revoked_at IS NULL AND agent IN ('obs-1','obs-2','obs-3','obs-4')") >= 8,
  'grants=' + scalar("SELECT COUNT(*) AS n FROM room_readers WHERE revoked_at IS NULL AND agent IN ('obs-1','obs-2','obs-3','obs-4')"));
record('observers received no room deliveries',
  scalar("SELECT COUNT(*) AS n FROM room_deliveries WHERE recipient IN ('obs-1','obs-2','obs-3','obs-4')") === 0,
  'deliveries=' + scalar("SELECT COUNT(*) AS n FROM room_deliveries WHERE recipient IN ('obs-1','obs-2','obs-3','obs-4')"));

const issueFiles = existsSync(issues) ? readdirSync(issues).filter(name => /^ISS-.*\.json$/.test(name)) : [];
const issueRecords = issueFiles.map(name => { try { return JSON.parse(readFileSync(join(issues, name), 'utf8')); } catch { return null; } })
  .filter((row): row is any => Boolean(row));
const categories = new Set(issueRecords.map(row => String(row.category)));
const reporters = new Set(issueRecords.flatMap(row => (row.occurrences ?? []).map((entry: any) => String(entry.agent))));
record('at least four Manifold issues', issueRecords.length >= 4, 'issues=' + issueRecords.length);
record('at least three issue categories', categories.size >= 3, 'categories=' + [...categories].join(','));
record('a PM filed an issue', reporters.has('pm-1') || reporters.has('pm-2'), 'reporters=' + [...reporters].join(','));
record('an observer filed an issue', ['obs-1', 'obs-2', 'obs-3', 'obs-4'].some(agent => reporters.has(agent)),
  'reporters=' + [...reporters].join(','));

const launched = (snapshot: any): any[] => {
  const list = snapshot?.result?.agents ?? [];
  return list.filter((agent: any) => agent.workspace_id === 'w9' &&
    String(agent.name ?? '').startsWith('team-')) .concat(list.filter((agent: any) => agent.workspace_id === 'w9' &&
      String(agent.name ?? '').startsWith('t11-lead')));
};
const agentsAll = launched(json('agents-all.json'));
const agentsScaled = launched(json('agents-scaled.json'));
const tabsAll = (json('tabs-all.json')?.result?.tabs ?? []).filter((tab: any) => tab.workspace_id === 'w9');
const tabsScaled = (json('tabs-scaled.json')?.result?.tabs ?? []).filter((tab: any) => tab.workspace_id === 'w9');
const perTab = new Map<string, number>();
for (const agent of agentsAll) perTab.set(String(agent.tab_id), (perTab.get(String(agent.tab_id)) ?? 0) + 1);
const maxPerTab = Math.max(0, ...perTab.values());
record('thirteen agents observed initially', agentsAll.length >= 13, 'agents=' + agentsAll.length);
record('scaling added the seventeenth agent', agentsScaled.length >= 17, 'agents=' + agentsScaled.length);
record('every tab holds at most a 2x2 grid', maxPerTab <= 4, 'maxPerTab=' + maxPerTab);
record('at least four tabs were created', tabsAll.length >= 4, 'tabs=' + tabsAll.length);
record('scaling added agents within the 2x2 limit',
  agentsScaled.length >= 17 && maxPerTab <= 4 && tabsScaled.length >= 4,
  'agents=' + agentsScaled.length + ' tabs=' + tabsScaled.length + ' maxPerTab=' + maxPerTab);
record('overflow tab created for a six-member team',
  tabsScaled.some((tab: any) => String(tab.label).includes('-2-of-')),
  'labels=' + tabsScaled.map((tab: any) => tab.label).join('|'));

const leadSession = (() => {
  const dir = join(root, '.pi/manifold/sessions/lead');
  if (!existsSync(dir)) return '';
  return readdirSync(dir).filter(name => name.endsWith('.jsonl'))
    .map(name => readFileSync(join(dir, name), 'utf8')).join('\n');
})();
const assistantDone = leadSession.split('\n').some(line => {
  try {
    const entry = JSON.parse(line);
    const message = entry.message ?? entry;
    return message.role === 'assistant' && JSON.stringify(message.content ?? '').includes('LIVE-11-DONE');
  } catch { return false; }
});
record('lead reported completion', existsSync(join(evidence, 'lead-done')) || assistantDone,
  'lead-done=' + existsSync(join(evidence, 'lead-done')) + ' assistant=' + assistantDone);

const test = spawnSync(process.execPath, ['--test', 'test/queue.test.js', 'test/api.test.js'],
  { cwd: repo, encoding: 'utf8', timeout: 120000 });
record('seed repo acceptance tests pass', test.status === 0,
  'status=' + test.status + ' ' + String(test.stdout ?? test.stderr).slice(-600));
const build = spawnSync('npm', ['run', 'build'], { cwd: repo, encoding: 'utf8', timeout: 60000 });
record('seed repo build passes', build.status === 0,
  'status=' + build.status + ' ' + String(build.stdout ?? build.stderr).slice(-300));

finish();
