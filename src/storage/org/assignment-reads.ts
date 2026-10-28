import { AssignmentSchema, ClaimSchema } from '../../types/org.ts';
import type { Assignment } from '../../types/org.ts';
import type { Request } from '../../types/protocol.ts';
import { PHASE_EVIDENCE_LIMIT } from '../../types/protocol.ts';
import type { Database } from '../database.ts';
import { ManifoldError, requireThat } from '../../errors.ts';

export function readAssignment(database: Database, id: string): Assignment {
  const row = database.get('SELECT * FROM assignments WHERE id=?', id);
  requireThat(row, 'INVALID_REQUEST', 'Unknown assignment. Read org.assignments and copy its exact id; never guess or repair IDs.');
  try {
    const claims = database.all('SELECT * FROM claims WHERE assignment=? ORDER BY acquired_at,id', id).map(c =>
      ClaimSchema.parse({ id: c.id, assignment: c.assignment, kind: c.kind, scope: c.scope, acquiredAt: c.acquired_at, releasedAt: c.released_at }));
    const taskRow = database.get('SELECT deps_json FROM tasks WHERE id=?', row.task) as { deps_json?: string } | undefined;
    const deps = JSON.parse(String(taskRow?.deps_json ?? '[]')) as unknown;
    const waiting = Array.isArray(deps) && deps.some(dep =>
      (database.get('SELECT state FROM tasks WHERE id=?', String(dep)) as { state?: string } | undefined)?.state !== 'done');
    return AssignmentSchema.parse({ id: row.id, parent: row.parent, task: row.task, featureRevision: row.feature_revision,
      assigner: row.assigner, assignee: row.assignee, team: row.team, goal: row.goal,
      exclusions: JSON.parse(String(row.exclusions)), acceptance: row.acceptance, state: row.state, waiting,
      createdAt: row.created_at, updatedAt: row.updated_at, claims });
  } catch { throw new ManifoldError('STORAGE_UNAVAILABLE', 'Corrupt assignment record; preserve history.'); }
}

// Derived guidance only: mutations still enforce identity, topology and current phase.
export function nextAction(a: Assignment, actor: string) {
  if (['completed', 'failed', 'cancelled'].includes(a.state)) return 'none' as const;
  if (a.waiting) return 'wait' as const;
  if (a.assignee === actor && a.state === 'assigned') return 'report' as const;
  if (a.assigner === actor && ['reported', 'completion_sent'].includes(a.state)) return 'finalize' as const;
  if (a.assignee === actor && a.state === 'finalized') return 'complete' as const;
  return 'wait' as const;
}

export function assignmentPage(database: Database, actor: string, owner: boolean,
  request: Extract<Request, { op: 'org.assignments' }>, projectAllowed = false) {
  const project = request.scope === 'project';
  requireThat(!project || owner || projectAllowed, 'DENIED',
    'Project assignment visibility requires teams.permissions.<role>.readProjectAssignments = true.');
  const rows = project
    ? database.all('SELECT id FROM assignments WHERE id>? ORDER BY id LIMIT ?', request.after ?? '', request.limit + 1)
    : database.all('SELECT id FROM assignments WHERE id>? AND (?=1 OR assigner=? OR assignee=?) ORDER BY id LIMIT ?',
      request.after ?? '', owner ? 1 : 0, actor, actor, request.limit + 1);
  const window = rows.slice(0, request.limit);
  const items = window.map(row => {
    const assignment = readAssignment(database, String(row.id));
    const action = nextAction(assignment, actor);
    if (project && !owner) return {
      id: assignment.id, task: assignment.task, team: assignment.team,
      assigner: assignment.assigner, assignee: assignment.assignee,
      state: assignment.state, nextAction: action,
      createdAt: assignment.createdAt, updatedAt: assignment.updatedAt,
    };
    return { ...assignment, nextAction: action };
  });
  return { items, next: rows.length > request.limit ? String(window.at(-1)!.id) : null };
}

// The parent chain lets an accountable ancestor read a descendant's phase history.
function isParty(database: Database, id: string, actor: string, owner: boolean): boolean {
  if (owner) return true;
  let current: string | null = id;
  const seen = new Set<string>();
  while (current && !seen.has(current)) {
    seen.add(current);
    const row = database.get('SELECT parent,assigner,assignee FROM assignments WHERE id=?', current) as
      { parent?: string | null; assigner?: string; assignee?: string } | undefined;
    if (!row) return false;
    if (row.assigner === actor || row.assignee === actor) return true;
    current = row.parent ?? null;
  }
  return false;
}

export function phasePage(database: Database, actor: string, owner: boolean,
  request: Extract<Request, { op: 'org.phases' }>) {
  readAssignment(database, request.assignment);
  requireThat(isParty(database, request.assignment, actor, owner), 'DENIED',
    'Only a party to this assignment may read its phase history.');
  if (request.phase !== undefined) {
    const row = database.get('SELECT assignment,detail FROM assignment_phases WHERE rowid=?', request.phase) as
      { assignment?: string; detail?: string } | undefined;
    requireThat(row && row.assignment === request.assignment, 'INVALID_REQUEST', 'Unknown phase for this assignment.');
    const detail = String(row.detail ?? '');
    const start = Math.min(request.contentAfter, detail.length);
    const end = Math.min(start + request.chunk, detail.length);
    return { text: detail.slice(start, end), next: end < detail.length ? end : null, total: detail.length };
  }
  const rows = database.all(
    'SELECT rowid,phase,actor,detail,at FROM assignment_phases WHERE assignment=? AND rowid>? ORDER BY rowid LIMIT ?',
    request.assignment, request.after, request.limit + 1) as
    Array<{ rowid: number; phase: string; actor: string; detail: string; at: number }>;
  const window = rows.slice(0, request.limit);
  return {
    items: window.map(row => {
      const detail = String(row.detail);
      return { phase: String(row.phase), actor: String(row.actor), detail: detail.slice(0, PHASE_EVIDENCE_LIMIT),
        at: Number(row.at), truncated: detail.length > PHASE_EVIDENCE_LIMIT,
        cursor: Number(row.rowid), detailLength: detail.length };
    }),
    next: rows.length > request.limit ? Number(window.at(-1)!.rowid) : null,
  };
}
