import { createHash } from 'node:crypto';
import { z } from 'zod';

export const ISSUE_CATEGORIES = ['bug', 'ergonomics', 'docs', 'workflow', 'feature'] as const;
export type IssueCategory = typeof ISSUE_CATEGORIES[number];

/** Optional project block. Absent or active:false disables the feature entirely. */
export const IssueConfigSchema = z.strictObject({
  active: z.boolean(),
  path: z.string().min(1).max(4096).optional(),
  categories: z.array(z.enum(ISSUE_CATEGORIES)).min(1).max(5).optional(),
}).superRefine((value, context) => {
  if (value.active && !value.path) context.addIssue({
    code: 'custom', path: ['path'], message: 'An active issue block requires path.' });
  if (value.path && !value.path.startsWith('/')) context.addIssue({
    code: 'custom', path: ['path'],
    message: 'Issue path must be an absolute local directory; clone a git repository with SSH and point path at the working tree.' });
  if (value.categories && new Set(value.categories).size !== value.categories.length) context.addIssue({
    code: 'custom', path: ['categories'], message: 'Issue categories must be unique.' });
});
export type IssueConfig = z.infer<typeof IssueConfigSchema>;

export const ISSUE_COMMON_FIELDS = ['title', 'summary', 'severity', 'affected', 'evidence'] as const;
export const ISSUE_CATEGORY_FIELDS: Record<IssueCategory, readonly string[]> = {
  bug: ['steps', 'expected', 'actual', 'reproducibility'],
  ergonomics: ['attempted', 'friction', 'wouldHaveHelped', 'frequency'],
  docs: ['location', 'currentText', 'whyMisleading', 'proposedText'],
  workflow: ['currentFlow', 'breakingPoint', 'proposedChange', 'risk'],
  feature: ['problem', 'proposal', 'alternatives', 'impact', 'acceptanceIdea'],
};

export type IssueFieldSpec = {
  type: 'string' | 'enum';
  max: number;
  values?: readonly string[];
  description: string;
};
export const ISSUE_FIELD_SPECS: Record<string, IssueFieldSpec> = {
  title: { type: 'string', max: 120, description: 'Specific, searchable problem statement; no category prefix.' },
  summary: { type: 'string', max: 2000, description: 'What happened, where, and the impact — 2 to 4 sentences.' },
  severity: { type: 'enum', max: 16, values: ['blocker', 'major', 'minor'],
    description: 'blocker: cannot complete authorized work, data loss or security. major: costly or recurring. minor: cosmetic or single low impact.' },
  affected: { type: 'string', max: 512, description: 'The op, file path, menu item or skill section affected.' },
  evidence: { type: 'string', max: 32768, description: 'Exact input, exact output/error, expected vs actual, minimal reproduction.' },
  steps: { type: 'string', max: 4096, description: 'Numbered minimal reproduction steps.' },
  expected: { type: 'string', max: 2048, description: 'What should have happened.' },
  actual: { type: 'string', max: 2048, description: 'What happened instead.' },
  reproducibility: { type: 'enum', max: 16, values: ['always', 'sometimes', 'once'], description: 'How often it reproduces.' },
  attempted: { type: 'string', max: 2048, description: 'The task you were trying to complete.' },
  friction: { type: 'string', max: 2048, description: 'The exact point of friction and why it cost time or tokens.' },
  wouldHaveHelped: { type: 'string', max: 2048, description: 'The smallest change that would have removed the friction.' },
  frequency: { type: 'enum', max: 16, values: ['always', 'often', 'once'], description: 'How often this friction occurs.' },
  location: { type: 'string', max: 512, description: 'File and section, or command path.' },
  currentText: { type: 'string', max: 4096, description: 'Quote the current text exactly.' },
  whyMisleading: { type: 'string', max: 2048, description: 'Why the current text misleads or is incomplete.' },
  proposedText: { type: 'string', max: 4096, description: 'Proposed replacement or addition.' },
  currentFlow: { type: 'string', max: 4096, description: 'The workflow as currently documented or observed.' },
  breakingPoint: { type: 'string', max: 2048, description: 'Where the workflow breaks or forces a workaround.' },
  proposedChange: { type: 'string', max: 4096, description: 'The smallest change that fixes the flow.' },
  risk: { type: 'string', max: 2048, description: 'What could break or become harder.' },
  problem: { type: 'string', max: 2048, description: 'The problem the feature solves; state it before the proposal.' },
  proposal: { type: 'string', max: 4096, description: 'What you propose, with the smallest useful scope.' },
  alternatives: { type: 'string', max: 2048, description: 'Alternatives considered and why they are worse.' },
  impact: { type: 'string', max: 2048, description: 'Who benefits and what becomes possible.' },
  acceptanceIdea: { type: 'string', max: 2048, description: 'How we would know it works.' },
};

export const ISSUE_TEMPLATE_VERSION = 'v1-' + createHash('sha256')
  .update(JSON.stringify({ common: ISSUE_COMMON_FIELDS, fields: ISSUE_FIELD_SPECS, categories: ISSUE_CATEGORY_FIELDS }))
  .digest('hex').slice(0, 12);

export const ISSUE_SKILL = 'manifold-issue';

export function issueTemplate(category: IssueCategory) {
  const required = [...ISSUE_COMMON_FIELDS, ...ISSUE_CATEGORY_FIELDS[category]];
  const fields = Object.fromEntries(required.map(name => [name, ISSUE_FIELD_SPECS[name]]));
  const example: Record<string, string> = {
    title: 'Exact problem in one searchable line',
    summary: 'What happened, where, and why it matters.',
    severity: 'major',
    affected: 'manifold op team.compose',
    evidence: 'Exact call, exact result, expected versus actual, minimal reproduction.',
  };
  for (const name of ISSUE_CATEGORY_FIELDS[category]) example[name] = 'Replace with the concrete observation.';
  return { category, templateVersion: ISSUE_TEMPLATE_VERSION, skill: ISSUE_SKILL, required, fields, example };
}

export const normalizeIssueText = (value: string): string =>
  value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');

export const ISSUE_PLACEHOLDER = /^(tbd|todo|n\/a|na|\.\.\.|<.*>)$/i;
export const ISSUE_SECRET = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer\s+[A-Za-z0-9._-]{16,}|\b(?:token|password|secret)\s*=\s*\S{8,}/i;

export function issueFingerprint(projectId: string, category: IssueCategory, title: string,
  affected: string, errorCode?: string): string {
  return createHash('sha256').update(JSON.stringify({
    projectId, category, title: normalizeIssueText(title),
    affected: normalizeIssueText(affected), errorCode: errorCode ?? '',
  })).digest('hex').slice(0, 32);
}

export function issueSimilarity(left: string, right: string): number {
  const a = new Set(normalizeIssueText(left).split(' ').filter(Boolean));
  const b = new Set(normalizeIssueText(right).split(' ').filter(Boolean));
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared += 1;
  return shared / (a.size + b.size - shared);
}
