import { z } from 'zod';
import { ManifoldError } from '../errors.ts';
import { RequestSchema } from './protocol.ts';
import { ISSUE_CATEGORIES, ISSUE_CATEGORY_FIELDS, ISSUE_COMMON_FIELDS } from './issue.ts';

type JsonSchema = {
  type?: string; const?: unknown; enum?: unknown[]; default?: unknown; minimum?: number;
  anyOf?: JsonSchema[]; oneOf?: JsonSchema[]; required?: string[];
  properties?: Record<string, JsonSchema>; additionalProperties?: unknown;
};

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
const variants = new Map<string, JsonSchema>();
for (const option of RequestSchema.options) {
  // SAFETY: every RequestSchema option is a strict object with a literal op discriminator.
  const name = String((option as unknown as { shape: { op: { value: string } } }).shape.op.value);
  variants.set(name, z.toJSONSchema(option, { target: 'draft-7', io: 'input' }) as JsonSchema);
}

export const OP_NAMES = [...variants.keys()];

const placeholders: Record<string, string> = {
  requestId: 'req-1', assignment: 'actual-assignment-id', task: 'actual-task-id',
  team: 'actual-team-id', intent: 'actual-intent-id', feature: 'actual-feature-id',
  agent: 'actual-agent-id', assignee: 'actual-agent-id', to: 'actual-agent-id', peer: 'actual-agent-id',
  conversationId: 'actual-conversation-id', template: 'declared-template', kind: 'implement',
  body: 'Result summary.', goal: 'Outcome to produce.', acceptance: 'Exact acceptance condition.',
  reason: 'Why this action is needed.', rationale: 'What must change.', evidence: '{"result":"..."}',
};

const valueFor = (name: string, schema: JsonSchema): JsonValue => {
  // SAFETY: JSON Schema const/enum/default values are JSON-compatible by construction.
  if (schema.const !== undefined) return schema.const as JsonValue;
  if (schema.enum?.length) return schema.enum[0] as JsonValue;
  if (schema.default !== undefined) return schema.default as JsonValue;
  const branch = schema.anyOf?.[0] ?? schema.oneOf?.[0];
  if (branch) return valueFor(name, branch);
  switch (schema.type) {
    case 'string': return placeholders[name] ?? 'value';
    case 'integer': case 'number': return schema.minimum ?? 1;
    case 'boolean': return true;
    case 'array': return [];
    case 'object': {
      const value: Record<string, JsonValue> = {};
      for (const key of schema.required ?? []) {
        const child = schema.properties?.[key];
        if (child) value[key] = valueFor(key, child);
      }
      return value;
    }
    default: return 'value';
  }
};

export type HelpEntry = {
  op: string;
  required: string[];
  fields: Record<string, JsonSchema>;
  example: Record<string, JsonValue>;
  requiredByCategory?: Record<string, string[]>;
  note?: string;
};

/** The authoritative, generated contract for one operation (or every operation name). */
export function helpFor(name?: string): { ops: string[] } | HelpEntry {
  if (!name) return { ops: OP_NAMES };
  const schema = variants.get(name);
  if (!schema) throw new ManifoldError('INVALID_REQUEST',
    'Unknown operation "' + name + '". Known: ' + OP_NAMES.join(', '));
  const example: Record<string, JsonValue> = { op: name };
  for (const key of schema.required ?? []) {
    if (key === 'op') continue;
    const child = schema.properties?.[key];
    if (child) example[key] = valueFor(key, child);
  }
  const entry: HelpEntry = { op: name, required: schema.required ?? [], fields: schema.properties ?? {}, example };
  if (name === 'whoami') entry.note = 'Response rooms[] lists rooms available through active membership or a read grant; [] means neither exists yet (owner oversight is separate), not that the project has no rooms. Project rooms are discoverable through org.teams[].room; a grant appears after it is issued.';
  if (name === 'room.read') entry.note = 'DENIED means no active team membership, active room read grant, or owner oversight. Unknown and ungranted room ids currently share the denial; use org.teams[].room and whoami.rooms, and wait for the grant instead of polling.';
  if (name === 'org.teams' || name === 'org.tasks') entry.note = 'This read has no scope field and returns project-level team/task metadata to any bound agent. Only org.assignments accepts scope self|project; project assignment scope requires readProjectAssignments and is redacted for non-owners.';
  if (name === 'issue.open') {
    entry.requiredByCategory = Object.fromEntries(ISSUE_CATEGORIES.map(category => [category, [
      'op', 'requestId', 'category', 'templateVersion',
      ...ISSUE_COMMON_FIELDS, ...ISSUE_CATEGORY_FIELDS[category],
    ]]));
    entry.note = 'Category-specific fields are required in addition to the common required fields; ' +
      'call issue.template for the chosen category.';
  }
  return entry;
}
