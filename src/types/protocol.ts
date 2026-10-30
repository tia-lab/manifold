import { z } from 'zod';
import { AgentSchema, Id } from './policy.ts';
import { ISSUE_CATEGORIES } from './issue.ts';
import { BindingSchema } from './storage.ts';
import {
  AssignmentSchema, BoundsSchema, CapsSchema, ClaimSchema, GrantCapabilitySchema, GrantScopeSchema, LaunchSchema,
  MemberGrantViewSchema, MemberInputSchema, MemberSlotSchema, PlanTaskSchema, RetirePolicySchema, RoomPolicySchema,
  RoomSummarySchema, TaskSchema, TeamSchema, TeamViewSchema, TopologySchema,
} from './org.ts';

export const ErrorCodeSchema = z.enum([
  'INVALID_REQUEST', 'DENIED', 'STALE_POLICY', 'STALE_ATTEMPT', 'CONFLICT',
  'BUSY', 'LIMIT', 'STORAGE_UNAVAILABLE', 'TRANSPORT_DEGRADED', 'INACTIVE',
  'ROOM_NOT_FOUND', 'ROOM_NOT_GRANTED',
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;
const sequence = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const PHASE_EVIDENCE_LIMIT = 4096;
const page = { after: sequence.default(0), limit: z.number().int().min(1).max(50).default(20) };
const orgPage = { after: Id.optional(), limit: z.number().int().min(1).max(50).default(20) };
const reason = z.string().min(1).max(2048);
const evidence = z.union([
  z.string().min(1).max(65536),
  z.record(z.string(), z.unknown())
    .refine(value => Buffer.byteLength(JSON.stringify(value), 'utf8') <= 65536, 'Evidence exceeds 65536 bytes.'),
]).describe('Plain text, or the result object itself. A JSON string is accepted for compatibility; ' +
  'objects are encoded exactly once by Manifold. Never double-encode.');
const projection = {
  fields: z.array(z.string().min(1).max(64)).min(1).max(32).optional()
    .describe('Return only these item keys from a list read; omit for the full item.'),
};
const ClaimRequestSchema = z.strictObject({
  kind: z.enum(['path', 'shared-resource']), scope: z.string().min(1).max(1024),
  root: Id.optional().describe('Declared workspace root name; omit for the primary root.'),
});
export const SendSchema = z.strictObject({
  op: z.literal('send'), requestId: Id, to: Id, conversationId: Id,
  body: z.string().min(1).max(65536).refine(s => Buffer.byteLength(JSON.stringify(s), 'utf8') <= 65536),
  correlationId: Id.optional(),
  // Pillar 1 (§3.3): a priority send is a normal message row plus a flag, so both fields stay
  // optional and a request without them parses exactly as it did before (no default is
  // materialised, so the retry digest of an unflagged send is unchanged).
  priority: z.boolean().optional()
    .describe('Interrupt the recipient: requires canInterrupt, a reason, and the per-recipient priority ration.'),
  reason: z.string().min(1).max(4096).optional()
    .describe('Why the recipient must stop and read now; required with priority, audited on accept.'),
});
export const AckSchema = z.strictObject({
  op: z.literal('ack'), requestId: Id, messageId: Id,
});
const roomBody = z.string().min(1).max(65536).refine(s => Buffer.byteLength(JSON.stringify(s), 'utf8') <= 65536);
export const RoomPostSchema = z.strictObject({
  op: z.literal('room.post'), requestId: Id, room: Id, conversationId: Id,
  body: roomBody, correlationId: Id.optional(),
});
// Pillar 3 (3c): every axis of the digest is capped by these constants, in the schema and in
// the query that fills it, so the summary can never grow with room history.
export const ROOM_DIGEST_PARTICIPANTS = 32;
export const ROOM_DIGEST_RECENT = 10;
export const ROOM_DIGEST_PREVIEW = 120;
export const RoomDigestSchema = z.strictObject({ op: z.literal('room.digest'), room: Id });
export const RoomDigestItemSchema = z.strictObject({ sender: Id, at: sequence,
  preview: z.string().max(ROOM_DIGEST_PREVIEW).describe('A literal prefix of the real body, never a summary.') });
export const RoomDigestResultSchema = z.strictObject({ ok: z.literal(true),
  participants: z.array(Id).max(ROOM_DIGEST_PARTICIPANTS), messageCount: sequence, unread: sequence,
  recent: z.array(RoomDigestItemSchema).max(ROOM_DIGEST_RECENT) });
export const RoomReadSchema = z.strictObject({ op: z.literal('room.read'), room: Id,
  // Pillar 3 (3a): resolve the window from this member's durable cursor and advance it, so
  // re-orienting is stateless. Absent/false keeps today's caller-supplied after exactly.
  unreadOnly: z.boolean().default(false)
    .describe('Return only messages after your durable cursor for this room, then advance it.'),
  // Pillar 3 (3b): the same optional projection every other list read accepts, so a metadata-only
  // room read can omit bodies. Omitted fields means the full item, exactly as today.
  ...projection,
  ...page });
export const RoomMessageSchema = z.strictObject({
  id: Id, sequence, sender: Id, conversationId: Id, correlationId: Id.nullable(),
  body: z.string(), createdAt: sequence,
});
export const RoomDeliveryItemSchema = RoomMessageSchema.extend({ room: Id });
export const RoomReadPageSchema = z.strictObject({
  ok: z.literal(true), items: z.array(RoomMessageSchema), next: sequence.nullable(),
});
export const RoomPostResultSchema = z.strictObject({
  accepted: z.literal(true), op: z.literal('room.post'), messageId: Id, room: Id, delivered: sequence,
});
export const TeamComposeSchema = z.strictObject({
  op: z.literal('team.compose'), requestId: Id, template: Id, name: Id.optional(),
  size: z.number().int().min(1).max(16).optional(),
  topology: TopologySchema.optional(),
  reason,
  launch: z.boolean().default(true),
  room: z.boolean().optional(),
});
export const TeamScaleSchema = z.strictObject({
  op: z.literal('team.scale'), requestId: Id, team: Id,
  add: MemberInputSchema.optional(), remove: Id.optional(), reason,
  launch: z.boolean().default(false),
});
export const TeamLaunchSchema = z.strictObject({
  op: z.literal('team.launch'), requestId: Id, intent: Id,
});
export const TeamReconcileSchema = z.strictObject({
  op: z.literal('team.reconcile'), requestId: Id, intent: Id,
  outcome: z.enum(['success', 'failed']),
  observedName: z.string().min(1).max(64).optional(),
  observedPane: z.string().min(1).max(128).optional(),
  agent: Id.optional(), evidence: z.string().min(1).max(8192).optional(),
});
export const TeamRoomSchema = z.strictObject({
  op: z.literal('team.room'), requestId: Id, team: Id, enabled: z.boolean(), reason,
});
export const RoomGrantSchema = z.strictObject({
  op: z.literal('room.grant'), requestId: Id, room: Id, agent: Id, reason,
});
export const RoomRevokeSchema = z.strictObject({
  op: z.literal('room.revoke'), requestId: Id, room: Id, agent: Id, reason,
});
export const RoomRequestSchema = z.strictObject({
  op: z.literal('room.request'), requestId: Id, room: Id, reason,
});
export const TeamDrainSchema = z.strictObject({ op: z.literal('team.drain'), requestId: Id, team: Id });
export const TeamRetireSchema = z.strictObject({ op: z.literal('team.retire'), requestId: Id, team: Id });
export const TeamArchiveSchema = z.strictObject({ op: z.literal('team.archive'), requestId: Id, team: Id });
export const TaskCreateSchema = z.strictObject({
  op: z.literal('task.create'), requestId: Id, feature: Id, kind: Id,
  deps: z.array(Id).max(64).default([]), body: z.string().min(1).max(65536),
});
export const TaskDepsSchema = z.strictObject({
  op: z.literal('task.deps'), requestId: Id, task: Id, deps: z.array(Id).max(64),
});
export const AssignSchema = z.strictObject({
  op: z.literal('assign'), requestId: Id, task: Id, team: Id, assignee: Id.optional(),
  parent: Id.optional(), goal: z.string().min(1).max(4096),
  exclusions: z.array(z.string().min(1).max(1024)).max(16).default([]),
  acceptance: z.string().min(1).max(8192),
  claims: z.array(ClaimRequestSchema).max(8).default([]),
  deadlineMs: z.number().int().min(1000).max(604800000).optional(),
});
export const FeaturePlanSchema = z.strictObject({
  op: z.literal('feature.plan'), requestId: Id, feature: Id,
  tasks: z.array(PlanTaskSchema).min(1).max(64),
});
export const DispatchSchema = z.strictObject({
  op: z.literal('dispatch'), requestId: Id, task: Id,
  goal: z.string().min(1).max(4096), acceptance: z.string().min(1).max(8192),
  exclusions: z.array(z.string().min(1).max(1024)).max(16).default([]),
  claims: z.array(ClaimRequestSchema).max(8).default([]),
  assignee: Id.optional(), parent: Id.optional(),
});
// Pillar 2 (§2.5): per-member permission grants. Both are authority mutations: a fenced
// session cannot grant itself authority, and a grant may only add what the blueprint lacks.
export const MemberGrantSchema = z.strictObject({
  op: z.literal('member.grant'), requestId: Id, agent: Id,
  capability: GrantCapabilitySchema,
  scope: GrantScopeSchema.optional()
    .describe('Required for compose and scale (templates); retireOwn is always "own"; omit for boolean capabilities.'),
  expiresAt: z.number().int().min(0).optional()
    .describe('Absolute epoch milliseconds. Omit for a grant that does not expire.'),
  reason,
});
export const MemberRevokeSchema = z.strictObject({
  op: z.literal('member.revoke'), requestId: Id, agent: Id,
  capability: GrantCapabilitySchema,
  scope: GrantScopeSchema.optional().describe('The same scope the grant was made with; omit for boolean capabilities.'),
  reason,
});
export const ReportSchema = z.strictObject({ op: z.literal('report'), requestId: Id, assignment: Id, evidence });
export const FinalizeSchema = z.strictObject({
  op: z.literal('finalize'), requestId: Id, assignment: Id, decision: z.enum(['accept', 'rework']),
  rationale: z.string().min(1).max(2048).optional()
    .describe('Required when decision is rework; must be absent for accept.'),
});
export const CompleteSchema = z.strictObject({ op: z.literal('complete'), requestId: Id, assignment: Id, evidence });
export const FailSchema = z.strictObject({
  op: z.literal('fail'), requestId: Id, assignment: Id, reason,
  outcome: z.enum(['failed', 'cancelled']).default('failed'),
});
// One read for the next action: identity, permissions, assignments and pending mail.
export const NowSchema = z.strictObject({ op: z.literal('now') });
// In-band contract: the authoritative field list and a scaffolded example for one op.
export const HelpSchema = z.strictObject({
  op: z.literal('help'),
  for: z.string().min(1).max(64).optional().describe('Operation name; omit to list every operation.'),
});
// Read-only operator diagnosis; works without an activation.
export const DiagnoseSchema = z.strictObject({ op: z.literal('diagnose') });
// One paged read over the organization instead of six separate list verbs.
export const OrgListSchema = z.strictObject({
  op: z.literal('org.list'),
  kind: z.enum(['teams', 'tasks', 'assignments', 'phases', 'ready', 'launches']),
  after: Id.optional(), limit: z.number().int().min(1).max(50).default(20),
  assignment: Id.optional().describe('Required when kind is "phases".'),
  scope: z.enum(['self', 'project']).default('self')
    .describe('Assignments only: project scope requires the readProjectAssignments permission and returns a redacted summary for non-owners.'),
  ...projection,
});
// Agent feedback loop. Fields are permissive at the request boundary; IssueService enforces
// the category-specific required set, placeholders and byte limits.
export const IssueTemplateSchema = z.strictObject({
  op: z.literal('issue.template'),
  category: z.enum(ISSUE_CATEGORIES),
});
export const IssueOpenSchema = z.strictObject({
  op: z.literal('issue.open'), requestId: Id, category: z.enum(ISSUE_CATEGORIES),
  templateVersion: z.string().min(1).max(64),
  title: z.string().min(1).max(120), summary: z.string().min(1).max(2000),
  severity: z.enum(['blocker', 'major', 'minor']),
  affected: z.string().min(1).max(512), evidence: z.string().min(1).max(32768),
  steps: z.string().min(1).max(4096).optional(), expected: z.string().min(1).max(2048).optional(),
  actual: z.string().min(1).max(2048).optional(),
  reproducibility: z.enum(['always', 'sometimes', 'once']).optional(),
  attempted: z.string().min(1).max(2048).optional(), friction: z.string().min(1).max(2048).optional(),
  wouldHaveHelped: z.string().min(1).max(2048).optional(),
  frequency: z.enum(['always', 'often', 'once']).optional(),
  location: z.string().min(1).max(512).optional(), currentText: z.string().min(1).max(4096).optional(),
  whyMisleading: z.string().min(1).max(2048).optional(), proposedText: z.string().min(1).max(4096).optional(),
  currentFlow: z.string().min(1).max(4096).optional(), breakingPoint: z.string().min(1).max(2048).optional(),
  proposedChange: z.string().min(1).max(4096).optional(), risk: z.string().min(1).max(2048).optional(),
  problem: z.string().min(1).max(2048).optional(), proposal: z.string().min(1).max(4096).optional(),
  alternatives: z.string().min(1).max(2048).optional(), impact: z.string().min(1).max(2048).optional(),
  acceptanceIdea: z.string().min(1).max(2048).optional(),
  extend: Id.optional(), forceNew: z.boolean().optional(), newReason: z.string().min(1).max(2048).optional(),
});
// Terminal assignment transition: completed maps to complete, failed maps to fail.
export const AssignmentCloseSchema = z.strictObject({
  op: z.literal('assignment.close'), requestId: Id, assignment: Id,
  outcome: z.enum(['completed', 'failed']),
  evidence: evidence.optional().describe('Required when outcome is completed.'),
  reason: reason.optional().describe('Required when outcome is failed.'),
});
export const RequestSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('status') }),
  z.strictObject({ op: z.literal('peers'), after: Id.optional(), limit: page.limit, ...projection }),
  z.strictObject({ op: z.literal('inbox'), ...page, ...projection }),
  z.strictObject({ op: z.literal('history'), ...page, peer: Id.optional(), ...projection }), SendSchema, AckSchema,
  RoomPostSchema, RoomReadSchema, RoomDigestSchema,
  HelpSchema, NowSchema, DiagnoseSchema, OrgListSchema, AssignmentCloseSchema,
  IssueTemplateSchema, IssueOpenSchema,
  z.strictObject({ op: z.literal('whoami') }),
  z.strictObject({ op: z.literal('org.status') }),
  z.strictObject({ op: z.literal('org.teams.config') }),
  z.strictObject({ op: z.literal('org.teams'), ...orgPage }),
  z.strictObject({ op: z.literal('org.tasks'), ...orgPage }),
  z.strictObject({ op: z.literal('org.assignments'), ...orgPage,
    scope: z.enum(['self', 'project']).default('self')
      .describe('Project scope requires the readProjectAssignments permission; non-owners receive a redacted summary.') }),
  z.strictObject({ op: z.literal('org.phases'), assignment: Id, ...page,
    phase: sequence.optional().describe('Phase cursor from PhaseView.cursor; selects bounded content mode.'),
    contentAfter: sequence.default(0).describe('Character offset for content mode.'),
    chunk: z.number().int().min(1).max(PHASE_EVIDENCE_LIMIT).default(PHASE_EVIDENCE_LIMIT)
      .describe('Maximum characters returned in content mode.') }),
  z.strictObject({ op: z.literal('org.ready'), ...orgPage }),
  z.strictObject({ op: z.literal('org.launches'), after: Id.optional(),
    limit: z.number().int().min(1).max(50).default(20), intent: Id.optional() }),
  TeamComposeSchema, TeamScaleSchema, TeamDrainSchema, TeamRetireSchema, TeamArchiveSchema,
  TeamLaunchSchema, TeamReconcileSchema, TeamRoomSchema,
  RoomGrantSchema, RoomRevokeSchema, RoomRequestSchema,
  TaskCreateSchema, TaskDepsSchema, FeaturePlanSchema, DispatchSchema,
  AssignSchema, MemberGrantSchema, MemberRevokeSchema, ReportSchema, FinalizeSchema, CompleteSchema, FailSchema,
]);
export const MutationResultSchema = z.strictObject({
  accepted: z.literal(true), op: z.enum(['send', 'ack']), messageId: Id, sequence,
});
export const OrgMutationOpSchema = z.enum([
  'team.compose', 'team.scale', 'team.drain', 'team.retire', 'team.archive',
  'team.launch', 'team.reconcile', 'team.room',
  'task.create', 'task.deps', 'feature.plan', 'dispatch',
  'assign', 'report', 'finalize', 'complete', 'fail', 'member.grant', 'member.revoke',
]);
export const OrgMutationResultSchema = z.strictObject({
  accepted: z.literal(true), op: OrgMutationOpSchema, id: Id,
  team: TeamSchema.optional(), task: TaskSchema.optional(),
  tasks: z.array(TaskSchema).min(1).max(64).optional(),
  assignment: AssignmentSchema.optional(), claims: z.array(ClaimSchema).optional(),
  room: RoomSummarySchema.nullable().optional(), intent: Id.optional(),
  launches: z.array(LaunchSchema).max(64).optional(),
  grant: MemberGrantViewSchema.optional(),
});
export const MessageSchema = z.strictObject({
  id: Id, sequence, projectId: Id, sender: Id, recipient: Id, conversationId: Id,
  correlationId: Id.nullable(), body: z.string(), kind: z.literal('note'),
  createdAt: z.number(), publishedAt: z.number().nullable(),
  observedAt: z.number().nullable(), processedAt: z.number().nullable(),
});
export const HintSchema = z.strictObject({ messageId: Id, sequence });
export const MessagePageSchema = z.object({ ok: z.literal(true), items: z.array(MessageSchema), next: sequence.nullable(),
  roomItems: z.array(RoomDeliveryItemSchema).optional() });
export const StatusSchema = z.object({ ok: z.literal(true), projectId: Id, binding: BindingSchema, pending: sequence,
  /** Pillar 1 (§3.3): unread priority mail for this recipient; absent when zero, as today. */
  priorityPending: sequence.optional() });
export const PeerSchema = AgentSchema.extend({
  canSend: z.boolean(), canReceive: z.boolean(),
  canSendTo: z.boolean(), canReceiveFrom: z.boolean(), bindingRegistered: z.boolean(),
});
export const PeerPageSchema = z.object({ ok: z.literal(true), items: z.array(PeerSchema), next: Id.nullable() });
export const OrgStatusSchema = z.strictObject({
  ok: z.literal(true), projectId: Id, blueprintDigest: z.string().nullable(),
  teams: sequence, tasks: sequence, assignments: sequence, activeAssignments: sequence, readyTasks: sequence,
});
export const TeamsBlueprintSummarySchema = z.strictObject({
  ok: z.literal(true), version: z.literal(1), digest: z.string(),
  templates: z.array(z.strictObject({
    id: Id, extends: Id.nullable(), memberSlots: z.array(MemberSlotSchema),
    topology: TopologySchema, bounds: BoundsSchema, acceptedTaskKinds: z.array(Id),
    retirePolicy: RetirePolicySchema, room: RoomPolicySchema,
  })),
  taskKinds: z.array(z.strictObject({ kind: Id, template: Id, plannerHint: z.string().optional() })),
  caps: CapsSchema, launchProfiles: z.array(Id),
});
export const TeamPageSchema = z.strictObject({ ok: z.literal(true), items: z.array(TeamViewSchema), next: Id.nullable() });
export const TaskPageSchema = z.strictObject({ ok: z.literal(true), items: z.array(TaskSchema), next: Id.nullable() });
export const AssignmentViewSchema = AssignmentSchema.extend({
  nextAction: z.enum(['report', 'finalize', 'complete', 'wait', 'none']),
});
export const AssignmentPageSchema = z.strictObject({ ok: z.literal(true), items: z.array(AssignmentViewSchema), next: Id.nullable() });
// Observer-facing project scope: identity/state only, never goal/acceptance/exclusions/evidence.
export const AssignmentSummaryViewSchema = z.strictObject({
  id: Id, task: Id, team: Id, assigner: Id, assignee: Id,
  state: AssignmentSchema.shape.state,
  nextAction: z.enum(['report', 'finalize', 'complete', 'wait', 'none']),
  createdAt: AssignmentSchema.shape.createdAt, updatedAt: AssignmentSchema.shape.updatedAt,
});
export const AssignmentSummaryPageSchema = z.strictObject({
  ok: z.literal(true), items: z.array(AssignmentSummaryViewSchema), next: Id.nullable(),
});
export const PhaseViewSchema = z.strictObject({
  phase: z.string().min(1).max(64), actor: Id, detail: z.string().max(PHASE_EVIDENCE_LIMIT),
  at: sequence, truncated: z.boolean(), cursor: sequence, detailLength: sequence,
});
export const PhasePageSchema = z.strictObject({ ok: z.literal(true), items: z.array(PhaseViewSchema), next: sequence.nullable() });
export const PhaseContentSchema = z.strictObject({
  ok: z.literal(true), text: z.string().max(PHASE_EVIDENCE_LIMIT), next: sequence.nullable(), total: sequence,
});
export const ReadyTaskSchema = TaskSchema.extend({ template: Id });
export const ReadyTaskPageSchema = z.strictObject({
  ok: z.literal(true), items: z.array(ReadyTaskSchema), next: Id.nullable(),
});
export const LaunchPageSchema = z.strictObject({
  ok: z.literal(true), items: z.array(LaunchSchema), next: Id.nullable(),
});
export const OrgMutationEnvelopeSchema = z.strictObject({ ok: z.literal(true), result: OrgMutationResultSchema });
export const MutationEnvelopeSchema = z.object({ ok: z.literal(true), result: MutationResultSchema,
  delivery: z.union([
    z.strictObject({ publishedAt: z.number().nullable(), observedAt: z.number().nullable(), processedAt: z.number().nullable() }),
    z.strictObject({ unavailable: z.literal(true) }),
  ]),
});
// Keep the provider-facing object root, but retain each operation's required fields.
// Zod remains authoritative for exact per-operation fields and byte limits.
const variants = RequestSchema.options.map(option => z.toJSONSchema(option, { target: 'draft-7', io: 'input' }));
const fields = new Map<string, unknown[]>();
for (const variant of variants) for (const [name, schema] of Object.entries(variant.properties ?? {})) {
  const choices = fields.get(name) ?? [];
  if (!choices.some(choice => JSON.stringify(choice) === JSON.stringify(schema))) choices.push(schema);
  fields.set(name, choices);
}
export const toolParameters = {
  type: 'object', additionalProperties: false, required: ['op'],
  examples: [
    { op: 'send', requestId: 'send-1', to: 'actual-peer-id', conversationId: 'actual-conversation-id', body: 'Processed result.' },
    { op: 'report', requestId: 'report-1', assignment: 'actual-assignment-id', evidence: JSON.stringify({ result: 42 }) },
    { op: 'complete', requestId: 'complete-1', assignment: 'actual-assignment-id', evidence: 'Finalized result acknowledged.' },
  ],
  allOf: [{ anyOf: variants }],
  properties: {
    ...Object.fromEntries([...fields].map(([name, choices]) => [name, choices.length === 1 ? choices[0] : { anyOf: choices }])),
    op: { type: 'string', enum: RequestSchema.options.map(option => option.shape.op.value),
      description: 'REQUIRED in EVERY call, including follow-up sends and completion. Never omit or infer op from other fields.' },
  },
};
export type Request = z.infer<typeof RequestSchema>;
export type Send = z.infer<typeof SendSchema>;
export type Ack = z.infer<typeof AckSchema>;
export type Message = z.infer<typeof MessageSchema>;
export type MutationResult = z.infer<typeof MutationResultSchema>;
export type OrgMutationResult = z.infer<typeof OrgMutationResultSchema>;
export type Hint = z.infer<typeof HintSchema>;
export type Status = z.infer<typeof StatusSchema>;
