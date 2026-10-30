import { z } from 'zod';
import { Id } from './policy.ts';

const Milliseconds = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const maxIdle = 30 * 24 * 60 * 60 * 1000;

export const TopologyModeSchema = z.enum(['sequential', 'mesh', 'hub', 'relay']);
export type TopologyMode = z.infer<typeof TopologyModeSchema>;

export interface Topology {
  mode: TopologyMode;
  phases?: Record<string, Topology>;
  rounds?: number;
  convergerRole?: string;
}
export const TopologySchema: z.ZodType<Topology> = z.lazy(() => z.strictObject({
  mode: TopologyModeSchema,
  phases: z.record(Id, TopologySchema)
    .refine(value => Object.keys(value).length <= 16, 'At most 16 phase topologies.').optional(),
  rounds: z.number().int().min(1).max(3).optional(),
  convergerRole: Id.optional(),
}));

export const MemberSlotSchema = z.strictObject({
  role: Id,
  count: z.number().int().min(1).max(16).default(1),
  /** Optional per-role expansion ceiling; must not undercut count. */
  maxCount: z.number().int().min(1).max(16).optional(),
  profile: z.string().min(1).max(128).optional(),
});
const BoundFields = {
  minMembers: z.number().int().min(1).max(16),
  maxMembers: z.number().int().min(1).max(16),
  maxConcurrentAssignments: z.number().int().min(1).max(16),
};
export const PartialBoundsSchema = z.strictObject({
  minMembers: BoundFields.minMembers.optional(), maxMembers: BoundFields.maxMembers.optional(),
  maxConcurrentAssignments: BoundFields.maxConcurrentAssignments.optional(),
});
export const BoundsSchema = z.strictObject(BoundFields)
  .refine(value => value.minMembers <= value.maxMembers, 'minMembers must not exceed maxMembers.');

export const RetirePolicySchema = z.strictObject({
  mode: z.enum(['owner', 'idle']),
  idleAfterMs: z.number().int().min(60000).max(maxIdle).optional(),
});

export const RoomPolicySchema = z.enum(['forbidden', 'optional', 'required']);
export type RoomPolicy = z.infer<typeof RoomPolicySchema>;
export const TemplateDefinitionSchema = z.strictObject({
  room: RoomPolicySchema.optional(),
  extends: Id.optional(),
  memberSlots: z.array(MemberSlotSchema).min(1).max(16).optional(),
  topology: TopologySchema.optional(),
  bounds: PartialBoundsSchema.optional(),
  acceptedTaskKinds: z.array(Id).max(64).optional(),
  retirePolicy: RetirePolicySchema.partial().optional(),
});

export const TaskKindSchema = z.strictObject({
  template: Id,
  plannerHint: z.string().min(1).max(2048).optional(),
});

const LaunchCredential = /(token|secret|password|passwd|api[-_]?key|credential|authorization|bearer|private[-_ ]?key)/i;
const EmbeddedCredentials = /:\/\/[^/\s@]+@/;
const noLaunchSecret = (value: string) => !LaunchCredential.test(value) && !EmbeddedCredentials.test(value);
export const LaunchProfileSchema = z.strictObject({
  kind: z.literal('pi'),
  executable: z.string().min(1).max(1024)
    .refine(value => !/\s/.test(value) && /(^|\/)pi$/.test(value) && noLaunchSecret(value),
      'Executable must be an approved pi binary path.'),
  model: z.string().min(1).max(256)
    .refine(value => !/\s/.test(value) && noLaunchSecret(value), 'Model must be a non-secret identifier.'),
  cwd: z.string().min(1).max(4096).refine(value => value.startsWith('/'), 'Launch cwd must be absolute.'),
  /** Optional declared workspace root the launch cwd is based on; omitted means the primary root. */
  root: Id.optional(),
  arguments: z.array(z.string().min(1).max(1024)
    .refine(value => noLaunchSecret(value), 'Launch arguments must not contain credentials.')
    .refine(value => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(value), 'Launch arguments must not contain environment assignments.')
    .refine(value => !/^--model(?:=|$)/.test(value), 'The launch model is supplied separately.')
    .refine(value => !/^--(manifold-agent|manifold-root|session-dir)(?:=|$)/.test(value),
      'Launch identity, project root and session directory are supplied by Manifold.'))
    .max(32).default([]),
  // 3e: a profile pins a pane (3c behaviour) or provisions one through a tab hint.
  pane: z.string().regex(/^[A-Za-z0-9]+:p[A-Za-z0-9]+$/, 'Launch pane must be a Herdr pane id.').optional(),
  tab: z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/, 'Launch tab label must be a Herdr-safe label.').optional(),
  newTab: z.boolean().default(false),
  timeoutMs: z.number().int().min(3000).max(300000).default(30000),
}).refine(value => !(value.pane && (value.tab || value.newTab)),
  'A launch profile either pins a pane or provisions one, never both.');
export const LaunchProfilesSchema = z.record(Id, LaunchProfileSchema)
  .refine(value => Object.keys(value).length <= 64, 'At most 64 launch profiles.');

export const DEFAULT_DEADLINES = {
  reportedMs: 600000, finalizedMs: 600000, completionSentMs: 600000, maxDeadlineMs: 86400000,
} as const;
const deadlineMs = z.number().int().min(1000).max(604800000);
export const DeadlinesSchema = z.strictObject({
  reportedMs: deadlineMs.default(DEFAULT_DEADLINES.reportedMs),
  finalizedMs: deadlineMs.default(DEFAULT_DEADLINES.finalizedMs),
  completionSentMs: deadlineMs.default(DEFAULT_DEADLINES.completionSentMs),
  maxDeadlineMs: deadlineMs.default(DEFAULT_DEADLINES.maxDeadlineMs),
}).refine(value => value.reportedMs <= value.maxDeadlineMs &&
  value.finalizedMs <= value.maxDeadlineMs && value.completionSentMs <= value.maxDeadlineMs,
  'Phase deadlines must not exceed maxDeadlineMs.');

export const CapsSchema = z.strictObject({
  maxTeams: z.number().int().min(1).max(64).default(64),
  maxMembersPerTeam: z.number().int().min(1).max(16).default(16),
  maxActiveAssignments: z.number().int().min(1).max(64).default(64),
  maxTeamsPerOwner: z.number().int().min(1).max(64).default(4),
  maxClaimsPerAssignment: z.number().int().min(1).max(8).default(8),
  meshMaxRounds: z.number().int().min(1).max(3).default(3),
});

// One capability model: compose (create), scale (grow/shrink), retireOwn
// (dismantle). Scope 'own' binds the actor to the team it created; 'all' is the
// human-facing lead's full scope and nothing else.
export const ComposePermissionSchema = z.strictObject({
  templates: z.array(Id).min(1).max(64),
  topologies: z.array(TopologyModeSchema).min(1).max(4).optional(),
});
export const ScalePermissionSchema = z.strictObject({
  templates: z.array(Id).min(1).max(64),
  scope: z.enum(['own', 'all']).default('own'),
});
export const PermissionSchema = z.strictObject({
  mayAssign: z.boolean().default(false),
  mayDispatch: z.boolean().default(false),
  compose: ComposePermissionSchema.optional(),
  scale: ScalePermissionSchema.optional(),
  retireOwn: z.enum(['none', 'own', 'all']).default('none'),
  /** Opt-in read-only project assignment summary; never exposes goals, acceptance or evidence. */
  readProjectAssignments: z.boolean().default(false),
  /** Pillar 1 (§3.3): may this role interrupt a recipient with a priority send? */
  canInterrupt: z.boolean().default(false),
});

// Pillar 2 (§2.5): per-member grants. A grant is a durable permission DELTA read at check
// time; it may only add a capability the blueprint does not give that role, never remove or
// weaken one. Grantable capabilities are exactly PermissionSchema's fields.
export const GrantCapabilitySchema = z.enum([
  'mayAssign', 'mayDispatch', 'compose', 'scale', 'retireOwn', 'readProjectAssignments', 'canInterrupt',
]);
export type GrantCapability = z.infer<typeof GrantCapabilitySchema>;
export const GrantScopeSchema = z.union([
  z.strictObject({ templates: z.array(Id).min(1).max(64) }),
  z.strictObject({ templates: z.array(Id).min(1).max(64), scope: z.enum(['own', 'all']) }),
  z.literal('own'),
]);
export type GrantScope = z.infer<typeof GrantScopeSchema>;
export const MemberGrantViewSchema = z.strictObject({
  agent: Id, capability: GrantCapabilitySchema, scope: GrantScopeSchema.nullable(),
  expiresAt: Milliseconds.nullable(),
});
export type MemberGrantView = z.infer<typeof MemberGrantViewSchema>;

export const TeamsBlueprintSchema = z.strictObject({
  version: z.literal(1),
  templates: z.record(Id, TemplateDefinitionSchema)
    .refine(value => Object.keys(value).length > 0 && Object.keys(value).length <= 64, '1..64 templates required.'),
  taskKinds: z.record(Id, TaskKindSchema)
    .refine(value => Object.keys(value).length <= 64, 'At most 64 task kinds.').default({}),
  caps: CapsSchema.default({ maxTeams: 64, maxMembersPerTeam: 16, maxActiveAssignments: 64, maxTeamsPerOwner: 4, maxClaimsPerAssignment: 8, meshMaxRounds: 3 }),
  permissions: z.record(Id, PermissionSchema).refine(value => Object.keys(value).length <= 64, 'At most 64 role permissions.').default({}),
  launchProfiles: LaunchProfilesSchema.optional(),
  deadlines: DeadlinesSchema.optional(),
});

export const ClaimKindSchema = z.enum(['path', 'shared-resource']);
export type ClaimKind = z.infer<typeof ClaimKindSchema>;
export const ClaimInputSchema = z.strictObject({
  kind: ClaimKindSchema, scope: z.string().min(1).max(1024),
  /** Optional declared workspace root; omitted means the primary root. */
  root: Id.optional(),
});
export const ClaimSchema = z.strictObject({
  id: Id, assignment: Id, kind: ClaimKindSchema, scope: z.string(),
  /** Workspace root the scope is relative to; omitted means the primary root. */
  root: Id.optional(),
  acquiredAt: Milliseconds, releasedAt: Milliseconds.nullable(),
});

export const MemberInputSchema = z.strictObject({
  agent: Id, role: Id, profile: z.string().min(1).max(128).optional(),
});
export const TeamMemberSchema = z.strictObject({
  team: Id, agent: Id, role: Id, profile: z.string().max(128).nullable(),
  joinedAt: Milliseconds, leftAt: Milliseconds.nullable(),
});

export const LaunchPurposeSchema = z.enum(['create', 'scale']);
export const LaunchStateSchema = z.enum(['requested', 'launching', 'launched', 'uncertain', 'failed']);
export const LaunchSchema = z.strictObject({
  id: Id, intent: Id, team: Id, agent: Id, purpose: LaunchPurposeSchema,
  profile: Id, name: z.string().min(1).max(64), pane: z.string().max(128),
  state: LaunchStateSchema, failureSource: z.enum(['inferred', 'definite']).nullable(),
  claimedAt: Milliseconds.nullable(),
  observedName: z.string().min(1).max(64).nullable(),
  observedPane: z.string().min(1).max(128).nullable(), detail: z.string().min(1).max(2048).nullable(),
  requestedAt: Milliseconds, updatedAt: Milliseconds,
});
export const CreationIntentStateSchema = z.enum(['proposed', 'launch_requested', 'reconciled']);
export const CreationIntentOutcomeSchema = z.enum(['success', 'failed', 'active']);
export const CreationIntentSchema = z.strictObject({
  id: Id, team: Id, template: Id, members: z.array(MemberInputSchema).max(16),
  proposedBy: Id, state: CreationIntentStateSchema,
  reconciledOutcome: CreationIntentOutcomeSchema.nullable(),
});

export const AwaitedPhaseSchema = z.enum(['reported', 'finalized', 'completion_sent', 'completed']);
export const ExpectationStateSchema = z.enum(['waiting', 'fulfilled', 'escalated']);
export const ExpectationSchema = z.strictObject({
  id: Id, owner: Id, assignment: Id, awaitedPhase: AwaitedPhaseSchema,
  deadline: Milliseconds, state: ExpectationStateSchema,
  createdAt: Milliseconds, resolvedAt: Milliseconds.nullable(),
});

export const TeamStateSchema = z.enum(['proposed', 'forming', 'active', 'draining', 'retired', 'archived']);
export const TaskStateSchema = z.enum(['pending', 'ready', 'assigned', 'done', 'failed', 'cancelled']);
export const AssignmentStateSchema = z.enum([
  'assigned', 'reported', 'finalized', 'completion_sent', 'completed', 'failed', 'cancelled',
]);

export const TeamSchema = z.strictObject({
  id: Id, template: Id, name: z.string().max(128), topology: TopologySchema, createdBy: Id,
  state: TeamStateSchema, blueprintDigest: z.string(),
  createdAt: Milliseconds, drainedAt: Milliseconds.nullable(), retiredAt: Milliseconds.nullable(),
  archivedAt: Milliseconds.nullable(), members: z.array(TeamMemberSchema),
  memberCount: z.number().int().min(0).max(16),
});
export const RoomSummarySchema = z.strictObject({ id: Id, closedAt: Milliseconds.nullable() });
export type RoomSummary = z.infer<typeof RoomSummarySchema>;
export const AssignmentCapacitySchema = z.strictObject({
  active: z.number().int().min(0).max(64),
  max: z.number().int().min(0).max(16),
});
export const TeamViewSchema = TeamSchema.extend({ room: RoomSummarySchema.nullable(), assignmentCapacity: AssignmentCapacitySchema });
export type TeamView = z.infer<typeof TeamViewSchema>;
export const BlockedDependencySchema = z.strictObject({
  task: Id,
  state: z.enum(['failed', 'cancelled']),
});
export const TaskSchema = z.strictObject({
  id: Id, feature: Id, kind: Id, deps: z.array(Id), body: z.string(),
  state: TaskStateSchema, assignee: Id.nullable(), waitingOn: z.array(Id).max(64).default([]),
  createdAt: Milliseconds, blockedBy: z.array(BlockedDependencySchema).max(64).default([]),
});
export const PlanTaskSchema = z.strictObject({
  ref: Id, kind: Id, deps: z.array(Id).max(64).default([]),
  body: z.string().min(1).max(65536),
});
export const CoordinationSignalSchema = z.strictObject({
  readyTasks: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  activeAssignments: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  teamActiveAssignments: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  teamMembers: z.number().int().min(0).max(16),
});
export const AssignmentSchema = z.strictObject({
  id: Id, parent: Id.nullable(), task: Id, featureRevision: z.string(),
  assigner: Id, assignee: Id, team: Id, goal: z.string(), exclusions: z.array(z.string()),
  acceptance: z.string(), state: AssignmentStateSchema,
  waiting: z.boolean(),
  createdAt: Milliseconds, updatedAt: Milliseconds, claims: z.array(ClaimSchema),
});

export type TeamsBlueprint = z.infer<typeof TeamsBlueprintSchema>;
export type Caps = z.infer<typeof CapsSchema>;
export type Permission = z.infer<typeof PermissionSchema>;
export type MemberSlot = z.infer<typeof MemberSlotSchema>;
export type Bounds = z.infer<typeof BoundsSchema>;
export type RetirePolicy = z.infer<typeof RetirePolicySchema>;
export type TemplateDefinition = z.infer<typeof TemplateDefinitionSchema>;
export type TaskKind = z.infer<typeof TaskKindSchema>;
export type MemberInput = z.infer<typeof MemberInputSchema>;
export type TeamMember = z.infer<typeof TeamMemberSchema>;
export type Team = z.infer<typeof TeamSchema>;
export type Task = z.infer<typeof TaskSchema>;
export type BlockedDependency = z.infer<typeof BlockedDependencySchema>;
export type Assignment = z.infer<typeof AssignmentSchema>;
export type PlanTask = z.infer<typeof PlanTaskSchema>;
export type CoordinationSignal = z.infer<typeof CoordinationSignalSchema>;
export type LaunchProfile = z.infer<typeof LaunchProfileSchema>;
export type Launch = z.infer<typeof LaunchSchema>;
export type Deadlines = z.infer<typeof DeadlinesSchema>;
export type AwaitedPhase = z.infer<typeof AwaitedPhaseSchema>;
export type ExpectationState = z.infer<typeof ExpectationStateSchema>;
export type Expectation = z.infer<typeof ExpectationSchema>;
export type CreationIntent = z.infer<typeof CreationIntentSchema>;
export type LaunchPurpose = z.infer<typeof LaunchPurposeSchema>;
export type LaunchState = z.infer<typeof LaunchStateSchema>;
export type Claim = z.infer<typeof ClaimSchema>;
export type ClaimInput = z.infer<typeof ClaimInputSchema>;
export type TeamState = z.infer<typeof TeamStateSchema>;
export type TaskState = z.infer<typeof TaskStateSchema>;
export type AssignmentState = z.infer<typeof AssignmentStateSchema>;

// Provisioning/termination boundaries: the storage layer never shells out itself.
export interface PaneProvision {
  pane: string;
  tab: string;
}
export interface PaneProvider {
  provide(teamId: string, label: string, options?: PaneOptions): PaneProvision;
  renameTab(tabId: string, label: string): void;
}
export interface PaneOptions {
  newTab?: boolean;
  cwd?: string;
  env?: Readonly<Record<string, string>>;
}
export interface CloseTarget {
  panes: string[];
  tabs: string[];
}
export interface SessionTerminator {
  close(target: CloseTarget): void;
}
export interface LaunchInput {
  name: string;
  profileId: string;
  profile: LaunchProfile;
  pane?: string;
  agent: string;
  root: string;
}
export interface LaunchObservation {
  name: string;
  pane: string;
  status: string;
}
export interface Launcher {
  launch(input: LaunchInput): LaunchObservation;
  // Optional non-blocking completion observation. Real Herdr launch returns
  // 'launching' and this method decides when the exact pane/agent is ready.
  observe?(input: LaunchInput): LaunchObservation | undefined;
}

export interface ResolvedTemplate {
  id: string;
  extends?: string;
  memberSlots: MemberSlot[];
  topology: Topology;
  bounds: Bounds;
  acceptedTaskKinds: string[];
  retirePolicy: RetirePolicy;
  room: RoomPolicy;
}
