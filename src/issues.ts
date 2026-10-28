import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { ManifoldError, requireThat } from './errors.ts';
import { digest } from './policy.ts';
import {
  ISSUE_CATEGORIES, ISSUE_CATEGORY_FIELDS, ISSUE_COMMON_FIELDS, ISSUE_FIELD_SPECS,
  ISSUE_PLACEHOLDER, ISSUE_SECRET, ISSUE_TEMPLATE_VERSION, issueFingerprint, issueSimilarity, issueTemplate,
} from './types/issue.ts';
import type { IssueCategory, IssueConfig } from './types/issue.ts';

export type IssueReporter = { agent: string; role: string };
export type IssueOpenInput = {
  category: IssueCategory; templateVersion: string; title: string; summary: string;
  severity: 'blocker' | 'major' | 'minor'; affected: string; evidence: string;
  extend?: string; forceNew?: boolean; newReason?: string;
  [field: string]: unknown;
};
export type IssueOpenResult = { created: string; replayed?: true } | { extended: string; reportCount: number; replayed?: true };
type Occurrence = {
  requestId: string; inputHash: string; reporter: string; agent: string; role: string;
  at: number; templateVersion: string; [field: string]: unknown;
};
type IssueRecord = {
  schemaVersion: 1; id: string; projectId: string; category: IssueCategory; title: string;
  summary: string; severity: string; affected: string; fingerprint: string;
  firstSeenAt: number; lastSeenAt: number; reportCount: number; occurrences: Occurrence[];
};

const ISSUE_FILE = /^ISS-[a-z0-9]+-[0-9a-f]{6}\.json$/;
const SEVERITY_RANK: Record<string, number> = { minor: 1, major: 2, blocker: 3 };
const NEW_PER_DAY = 5, EXTEND_PER_DAY = 20, DAY_MS = 86_400_000;

/**
 * File-backed issue reporting. The configured directory is the source of truth; nothing is
 * cloned, pushed or indexed. A report is accepted only after its JSON is atomically written.
 */
export class IssueService {
  private readonly projectId: string;
  private readonly config: IssueConfig;
  private readonly reporter: IssueReporter;
  constructor(projectId: string, config: IssueConfig, reporter: IssueReporter) {
    this.projectId = projectId;
    this.config = config;
    this.reporter = reporter;
  }

  template(category: string) {
    return issueTemplate(this.category(category));
  }

  open(input: IssueOpenInput): IssueOpenResult {
    const category = this.category(input.category);
    requireThat(input.templateVersion === ISSUE_TEMPLATE_VERSION, 'INVALID_REQUEST',
      'Template version is stale; call issue.template again.');
    validateInput(input, category);
    const directory = this.directory();
    const now = Date.now();
    return this.withLock(directory, () => {
      const records = this.scan(directory);
      const replay = this.replay(records, input);
      if (replay) return replay;
      const fingerprint = issueFingerprint(this.projectId, category, input.title, input.affected, errorCode(input));
      if (input.extend) {
        this.assertCaps(records, now, false);
        return this.extend(records, directory, input, input.extend, now);
      }
      const exact = records.find(record => record.fingerprint === fingerprint);
      if (exact) {
        this.assertCaps(records, now, false);
        return this.extend(records, directory, input, exact.id, now);
      }
      this.assertCaps(records, now, true);
      if (!input.forceNew) {
        const candidates = records.filter(record => record.projectId === this.projectId &&
          record.category === category && record.fingerprint !== fingerprint)
          .map(record => ({ record, score: issueSimilarity(input.title, record.title) }))
          .filter(candidate => candidate.score >= 0.5 || sameAffected(input.affected, candidate.record.affected))
          .sort((left, right) => right.score - left.score).slice(0, 3);
        if (candidates.length) throw new ManifoldError('CONFLICT',
          'Near match: ' + candidates.map(candidate => candidate.record.id + ' "' +
            candidate.record.title + '" (' + candidate.score.toFixed(2) + ')').join('; ') +
          '. Retry with extend:"<id>" or forceNew:true plus newReason.');
      }
      requireThat(!input.forceNew || Boolean(input.newReason?.trim()), 'INVALID_REQUEST',
        'forceNew requires newReason.');
      const record: IssueRecord = {
        schemaVersion: 1, id: issueId(), projectId: this.projectId, category,
        title: input.title.trim(), summary: input.summary.trim(), severity: input.severity,
        affected: input.affected.trim(), fingerprint, firstSeenAt: now, lastSeenAt: now,
        reportCount: 1, occurrences: [this.occurrence(input, now)],
      };
      this.write(directory, record);
      return { created: record.id };
    });
  }

  private category(value: string): IssueCategory {
    requireThat(this.config.active, 'INACTIVE', 'Issue reporting is not enabled for this project.');
    requireThat((ISSUE_CATEGORIES as readonly string[]).includes(value), 'INVALID_REQUEST',
      'Unknown issue category: ' + value + '. Known: ' + ISSUE_CATEGORIES.join(', '));
    const enabled = this.config.categories ?? ISSUE_CATEGORIES;
    requireThat((enabled as readonly string[]).includes(value), 'INVALID_REQUEST',
      'Issue category is not enabled: ' + value + '.');
    return value as IssueCategory;
  }

  private directory(): string {
    const path = this.config.path;
    requireThat(path, 'INACTIVE', 'Issue reporting has no configured path.');
    requireThat(existsSync(path) && statSync(path).isDirectory(), 'STORAGE_UNAVAILABLE',
      'Issue path is not a directory: ' + path);
    return path;
  }

  private scan(directory: string): IssueRecord[] {
    const records: IssueRecord[] = [];
    for (const name of readdirSync(directory).filter(name => ISSUE_FILE.test(name)).sort()) {
      try {
        const value = JSON.parse(readFileSync(join(directory, name), 'utf8'));
        if (value && value.schemaVersion === 1 && typeof value.id === 'string' &&
            Array.isArray(value.occurrences) && typeof value.fingerprint === 'string' &&
            typeof value.category === 'string' && typeof value.title === 'string') records.push(value);
      } catch { /* A malformed file is not allowed to break new reports. */ }
    }
    return records;
  }

  private replay(records: IssueRecord[], input: IssueOpenInput): IssueOpenResult | undefined {
    const requestId = String((input as { requestId?: unknown }).requestId ?? '');
    if (!requestId) return undefined;
    const hash = digest({ ...input, requestId: undefined });
    for (const record of records) {
      const occurrence = record.occurrences.find(entry => entry.requestId === requestId &&
        entry.agent === this.reporter.agent);
      if (!occurrence) continue;
      requireThat(occurrence.inputHash === hash, 'CONFLICT',
        'requestId was already used with different input; use a new requestId.');
      return record.occurrences[0] === occurrence
        ? { created: record.id, replayed: true }
        : { extended: record.id, reportCount: record.reportCount, replayed: true };
    }
    return undefined;
  }

  private assertCaps(records: IssueRecord[], now: number, creating: boolean): void {
    const mine = (at: number) => now - at < DAY_MS;
    if (creating) {
      const created = records.filter(record => record.occurrences[0]?.agent === this.reporter.agent &&
        mine(record.firstSeenAt)).length;
      requireThat(created < NEW_PER_DAY, 'LIMIT',
        'New issue limit reached for this agent (5 per 24h); extend an existing issue instead.');
    }
    const extended = records.reduce((count, record) => count +
      record.occurrences.filter(entry => entry.agent === this.reporter.agent && mine(entry.at)).length, 0);
    requireThat(extended < EXTEND_PER_DAY, 'LIMIT',
      'Issue report limit reached for this agent (20 occurrences per 24h).');
  }

  private extend(records: IssueRecord[], directory: string, input: IssueOpenInput,
    id: string, now: number): IssueOpenResult {
    const record = records.find(candidate => candidate.id === id);
    requireThat(record, 'INVALID_REQUEST', 'Unknown issue to extend: ' + id + '.');
    requireThat(record.category === input.category, 'INVALID_REQUEST',
      'Cannot extend ' + id + ' with a different category.');
    record.occurrences.push(this.occurrence(input, now));
    record.lastSeenAt = now;
    record.reportCount = record.occurrences.length;
    if ((SEVERITY_RANK[input.severity] ?? 0) > (SEVERITY_RANK[record.severity] ?? 0)) record.severity = input.severity;
    this.write(directory, record);
    return { extended: record.id, reportCount: record.reportCount };
  }

  private occurrence(input: IssueOpenInput, at: number): Occurrence {
    const fields: Record<string, unknown> = {};
    for (const name of [...ISSUE_COMMON_FIELDS, ...ISSUE_CATEGORY_FIELDS[input.category]]) {
      const value = (input as Record<string, unknown>)[name];
      if (typeof value === 'string') fields[name] = value.trim();
    }
    return {
      requestId: String((input as { requestId?: unknown }).requestId ?? ''),
      inputHash: digest({ ...input, requestId: undefined }),
      reporter: this.reporter.agent, agent: this.reporter.agent, role: this.reporter.role,
      at, templateVersion: ISSUE_TEMPLATE_VERSION, ...fields,
    };
  }

  private write(directory: string, record: IssueRecord): void {
    mkdirSync(directory, { recursive: true });
    atomicWrite(join(directory, record.id + '.json'), JSON.stringify(record, null, 2) + '\n');
    // Markdown is a rendered view; a render failure never invalidates the accepted JSON.
    try { atomicWrite(join(directory, record.id + '.md'), renderMarkdown(record)); } catch { /* JSON is authoritative. */ }
  }

  private withLock<T>(directory: string, run: () => T): T {
    const lock = join(directory, '.issue.lock');
    let handle: number | undefined;
    for (let attempt = 0; attempt < 40 && handle === undefined; attempt += 1) {
      try { handle = openSync(lock, 'wx'); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new ManifoldError('STORAGE_UNAVAILABLE',
          'Could not lock the issue directory: ' + String((error as Error).message));
        try {
          if (Date.now() - statSync(lock).mtimeMs > 30_000) { unlinkSync(lock); continue; }
        } catch { /* Lock disappeared between checks; retry. */ }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
    }
    requireThat(handle !== undefined, 'BUSY', 'Issue directory is locked; retry the same requestId.');
    try { writeFileSync(handle, String(process.pid)); return run(); }
    finally {
      try { closeSync(handle); } catch { /* Already closed by the runtime. */ }
      try { unlinkSync(lock); } catch { /* Another writer reclaimed a stale lock. */ }
    }
  }
}

function issueId(): string {
  return 'ISS-' + Date.now().toString(36) + '-' + randomBytes(3).toString('hex');
}

function atomicWrite(path: string, content: string): void {
  const temporary = path + '.' + process.pid + '.' + randomBytes(3).toString('hex') + '.tmp';
  writeFileSync(temporary, content, { mode: 0o600 });
  renameSync(temporary, path);
}

function errorCode(input: IssueOpenInput): string | undefined {
  const match = /\b([A-Z][A-Z0-9_]{3,})\b/.exec(input.evidence);
  return match?.[1];
}

function sameAffected(left: string, right: string): boolean {
  const normalized = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return normalized(left) === normalized(right);
}

function validateInput(input: IssueOpenInput, category: IssueCategory): void {
  requireThat(!(input.extend && input.forceNew), 'INVALID_REQUEST',
    'Choose extend or forceNew, never both.');
  requireThat(input.severity === 'blocker' || input.severity === 'major' || input.severity === 'minor',
    'INVALID_REQUEST', 'severity must be blocker, major or minor.');
  for (const name of [...ISSUE_COMMON_FIELDS, ...ISSUE_CATEGORY_FIELDS[category]]) {
    const spec = ISSUE_FIELD_SPECS[name];
    const raw = (input as Record<string, unknown>)[name];
    requireThat(typeof raw === 'string' && raw.trim().length > 0, 'INVALID_REQUEST',
      'Missing required field: ' + name + '.');
    const value = raw.trim();
    requireThat(value.length <= spec.max, 'INVALID_REQUEST',
      'Field too long: ' + name + ' (max ' + spec.max + ').');
    requireThat(!ISSUE_PLACEHOLDER.test(value), 'INVALID_REQUEST',
      'Placeholder is not acceptable in ' + name + '; write the concrete observation.');
    if (spec.type === 'enum') requireThat(spec.values?.includes(value), 'INVALID_REQUEST',
      name + ' must be one of: ' + (spec.values ?? []).join(', '));
  }
  for (const [name, raw] of Object.entries(input)) {
    if (typeof raw !== 'string' || name === 'requestId' || name === 'templateVersion') continue;
    requireThat(!ISSUE_SECRET.test(raw), 'INVALID_REQUEST',
      'Possible secret in ' + name + '; redact credentials before reporting.');
  }
}

function renderMarkdown(record: IssueRecord): string {
  const first = record.occurrences[0]!;
  const fields = [...ISSUE_COMMON_FIELDS, ...ISSUE_CATEGORY_FIELDS[record.category]]
    .filter(name => name !== 'title' && typeof first[name] === 'string');
  return [
    '# ' + record.title, '',
    '- **Issue:** ' + record.id,
    '- **Category:** ' + record.category,
    '- **Severity:** ' + record.severity,
    '- **Project:** ' + record.projectId,
    '- **Affected:** ' + record.affected,
    '- **Reported by:** ' + first.agent + ' (' + first.role + ')',
    '- **First seen:** ' + new Date(record.firstSeenAt).toISOString(),
    '- **Last seen:** ' + new Date(record.lastSeenAt).toISOString(),
    '- **Reports:** ' + record.reportCount, '',
    record.summary, '',
    ...fields.flatMap(name => ['## ' + name, '', String(first[name]), '']),
    '## Occurrences', '',
    ...record.occurrences.flatMap(entry =>
      ['- ' + new Date(entry.at).toISOString() + ' · ' + entry.agent + ' · ' + entry.requestId]),
    '',
  ].join('\n');
}
