import { z } from 'zod'
import { canonical } from '../policy.ts'
import { ManifestSchema, WorkspaceSchema } from '../types/policy.ts'
import { LimitsSchema } from '../types/limits.ts'
import { TeamsBlueprintSchema } from '../types/org.ts'
import type { Manifest } from '../types/policy.ts'
import type { TeamsBlueprint } from '../types/org.ts'

// Pillar 2 change classifier (.dev/phase0-arch.md §2.4). Pure: it takes the revision document
// of the generation in force, the validated documents of the generation being written, the live
// attempts and the durable team facts, and returns the agents that must restart.
//
// Safety rule: this classifier may only ever OVER-fence relative to a correct narrowing. Never
// under-fence. Anything it cannot prove — a missing or unreadable revision, a workspace change,
// a policy or blueprint field it does not classify — falls back to R0 and fences every live
// attempt. Rules apply in order; R2 is the only early return, and R3-R6 only ever ADD agents.

export const FenceScopeSchema = z.enum([
  'all', 'policy:member', 'policy:route', 'blueprint:permission', 'blueprint:structure', 'limits',
])
export type FenceScope = z.infer<typeof FenceScopeSchema>
export const FenceClassificationSchema = z.enum(['fallback', 'additive', 'widening', 'narrowing', 'mixed'])
export type FenceClassification = z.infer<typeof FenceClassificationSchema>

export interface FenceDecision {
  readonly scope: FenceScope
  readonly classification: FenceClassification
  readonly reason: string
}
export type FenceSet = ReadonlyMap<string, FenceDecision>

/**
 * The revision retained in `policy_revisions` (§2.8). `workspace` is part of the document
 * because a workspace change is an R0 trigger; a document without it (written before this
 * slice) fails the strict parse and therefore falls back to R0 rather than being trusted.
 */
export const RevisionDocumentSchema = z.strictObject({
  policy: ManifestSchema,
  teams: TeamsBlueprintSchema.nullable(),
  limits: LimitsSchema,
  workspace: WorkspaceSchema.nullable(),
})
export type RevisionDocument = z.infer<typeof RevisionDocumentSchema>

/** Durable facts R6 needs: the creators and active members of non-retired teams. */
export interface TeamFenceScope {
  readonly createdBy: string
  readonly members: readonly string[]
}
export interface ClassifyInput {
  /** Stored document of the generation in force; anything unparseable is R0. */
  readonly previous: unknown
  /** Documents of the generation being written (already validated by the rebind). */
  readonly target: RevisionDocument
  /** Every live attempt: R0 and R1 fence all of them. */
  readonly liveAgents: readonly string[]
  readonly teams: readonly TeamFenceScope[]
}

export function classifyRebind(input: ClassifyInput): FenceSet {
  const parsed = RevisionDocumentSchema.safeParse(input.previous)
  if (!parsed.success)
    return fallback(input.liveAgents, 'all', 'The previous policy revision is absent, unreadable or of an unknown shape (R0 fallback).')
  const previous = parsed.data
  const target = input.target
  // R0: the workspace block decides which directories claims and launches may address.
  if (canonical(previous.workspace) !== canonical(target.workspace))
    return fallback(input.liveAgents, 'all', 'The workspace block changed (R0 fallback).')
  // R1: limits feed the attempt ceiling and the scale-seat preflight, so rationing fences
  // everyone rather than risk spending against a stale ceiling.
  if (canonical(previous.limits) !== canonical(target.limits))
    return fallback(input.liveAgents, 'limits', 'Project limits changed (R1).')
  // Anything the rules below cannot attribute is an unknown change, and unknown means everyone.
  if (canonical(policyRemainder(previous.policy)) !== canonical(policyRemainder(target.policy)) ||
      (canonical(previous.policy) !== canonical(target.policy) &&
        (unclassifiedKeys(previous.policy, POLICY_KEYS).length > 0 ||
          unclassifiedKeys(target.policy, POLICY_KEYS).length > 0)))
    return fallback(input.liveAgents, 'all', 'Policy fields outside the classifier changed (R0 fallback).')
  if (canonical(blueprintRemainder(previous.teams)) !== canonical(blueprintRemainder(target.teams)) ||
      (canonical(previous.teams) !== canonical(target.teams) &&
        (unclassifiedKeys(previous.teams, BLUEPRINT_KEYS).length > 0 ||
          unclassifiedKeys(target.teams, BLUEPRINT_KEYS).length > 0)))
    return fallback(input.liveAgents, 'all', 'Blueprint fields outside the classifier changed (R0 fallback).')

  const fenced = new Map<string, FenceDecision>()
  const add = (agent: string, decision: FenceDecision): void => { if (!fenced.has(agent)) fenced.set(agent, decision) }

  // R2: an additive-only policy change. Existing sessions keep authority — they only lose the
  // ability to address the new agent until they restart (fail-closed, friction not a leak).
  const added = additiveOnly(previous, target)
  if (added) {
    for (const id of added)
      add(id, { scope: 'policy:member', classification: 'additive',
        reason: 'Agent ' + id + ' was declared by an additive policy change (R2); every existing agent is unchanged.' })
    return fenced
  }

  // R3: an agent removed, or its role/team/parent changed.
  const previousAgents = new Map(previous.policy.agents.map(agent => [agent.id, agent]))
  const targetAgents = new Map(target.policy.agents.map(agent => [agent.id, agent]))
  for (const [id, before] of previousAgents) {
    const after = targetAgents.get(id)
    if (!after) {
      add(id, { scope: 'policy:member', classification: 'narrowing', reason: 'Agent ' + id + ' was removed by this revision (R3).' })
      continue
    }
    if (canonical(before) !== canonical(after))
      add(id, { scope: 'policy:member', classification: 'mixed',
        reason: 'Agent ' + id + ' changed ' + changedFields(before, after) + ' (R3).' })
  }

  // R4: a role's routes changed. `sendTo` is directional (policy.ts canSend), so both the role
  // and every role that can route to it are fenced.
  for (const role of union(Object.keys(previous.policy.roles), Object.keys(target.policy.roles))) {
    const before = previous.policy.roles[role]?.sendTo ?? []
    const after = target.policy.roles[role]?.sendTo ?? []
    if (canonical(before) === canonical(after)) continue
    for (const agent of target.policy.agents) {
      const holds = agent.role === role
      const routes = routesTo(previous.policy, agent.role, role) || routesTo(target.policy, agent.role, role)
      if (!holds && !routes) continue
      add(agent.id, { scope: 'policy:route', classification: direction(before, after),
        reason: 'Routes for role ' + role + ' changed (R4); this agent ' + (holds ? 'holds that role' : 'can send to it') + '.' })
    }
  }

  // R5: blueprint permission for one role changed.
  const previousPermissions = previous.teams?.permissions ?? {}
  const targetPermissions = target.teams?.permissions ?? {}
  for (const role of union(Object.keys(previousPermissions), Object.keys(targetPermissions))) {
    const before = previousPermissions[role]
    const after = targetPermissions[role]
    if (canonical(before ?? null) === canonical(after ?? null)) continue
    for (const agent of target.policy.agents)
      if (agent.role === role)
        add(agent.id, { scope: 'blueprint:permission', classification: direction(before, after),
          reason: 'Blueprint permission for role ' + role + ' changed (R5).' })
  }

  // R6: blueprint structure changed. The blueprint is validated in memory on each mutation and
  // stamped into durable evidence, so everyone who can authorise a structural write — and every
  // team owner or active member — must restart.
  if (structureChanged(previous.teams, target.teams)) {
    for (const agent of target.policy.agents)
      if (holdsStructureAuthority(target.teams, agent.role))
        add(agent.id, { scope: 'blueprint:structure', classification: 'mixed',
          reason: 'Blueprint structure changed (R6); this agent can compose, scale, retire, assign or dispatch.' })
    for (const team of input.teams) {
      if (team.createdBy)
        add(team.createdBy, { scope: 'blueprint:structure', classification: 'mixed',
          reason: 'Blueprint structure changed (R6); this agent created a non-retired team.' })
      for (const member of team.members)
        add(member, { scope: 'blueprint:structure', classification: 'mixed',
          reason: 'Blueprint structure changed (R6); this agent is an active member of a non-retired team.' })
    }
  }
  return fenced
}

function fallback(liveAgents: readonly string[], scope: FenceScope, reason: string): FenceSet {
  const fenced = new Map<string, FenceDecision>()
  for (const agent of liveAgents) fenced.set(agent, { scope, classification: 'fallback', reason })
  return fenced
}

// Every field the rules above classify. A document carrying a field outside these sets is a
// shape this classifier does not understand, so a change to it is R0 — future-proofing: a new
// configuration field can never slip through as "no rule matched, nobody fenced".
const POLICY_KEYS = new Set(['version', 'projectId', 'humanFacingRole', 'roles', 'teamIds', 'agents', 'connection', 'issue'])
const BLUEPRINT_KEYS = new Set(['version', 'permissions', 'templates', 'taskKinds', 'caps', 'launchProfiles', 'deadlines'])
function unclassifiedKeys(document: object | null, classified: ReadonlySet<string>): string[] {
  return document === null ? [] : Object.keys(document).filter(key => !classified.has(key))
}
/** Fields the rules above do not classify: any change here is unknown, therefore R0. */
function policyRemainder(policy: Manifest) {
  return {
    version: policy.version, projectId: policy.projectId, humanFacingRole: policy.humanFacingRole,
    teamIds: policy.teamIds, connection: policy.connection, issue: policy.issue ?? null,
  }
}
function blueprintRemainder(teams: TeamsBlueprint | null) {
  return { present: teams !== null, version: teams?.version ?? null }
}

/**
 * R2: the transition adds agents and changes NOTHING else. Anything else — a role, a route, a
 * blueprint document, a removal, a changed existing agent — is another rule's job and must not
 * be excused as additive.
 */
function additiveOnly(previous: RevisionDocument, target: RevisionDocument): string[] | undefined {
  if (canonical(previous.teams) !== canonical(target.teams)) return undefined
  const withoutAgents = (policy: Manifest) => canonical({ ...policy, agents: [] })
  if (withoutAgents(previous.policy) !== withoutAgents(target.policy)) return undefined
  const before = new Map(previous.policy.agents.map(agent => [agent.id, canonical(agent)]))
  for (const agent of target.policy.agents) {
    const prior = before.get(agent.id)
    if (prior !== undefined && prior !== canonical(agent)) return undefined
  }
  if (previous.policy.agents.some(agent => !target.policy.agents.some(next => next.id === agent.id))) return undefined
  const added = target.policy.agents.filter(agent => !before.has(agent.id)).map(agent => agent.id)
  return added.length ? added : undefined
}

function union(left: readonly string[], right: readonly string[]): string[] {
  return [...new Set([...left, ...right])]
}

/** Mirrors the directional route test in policy.ts canSend, at role level (policy.ts is not edited). */
function routesTo(policy: Manifest, fromRole: string, toRole: string): boolean {
  return (policy.roles[fromRole]?.sendTo ?? []).some(route => route.role === toRole)
}

function changedFields(before: Record<string, unknown>, after: Record<string, unknown>): string {
  const fields = ['role', 'team', 'parentId'].filter(field => canonical(before[field] ?? null) !== canonical(after[field] ?? null))
  return fields.length ? fields.join(', ') : 'its declaration'
}

function structureChanged(previous: TeamsBlueprint | null, target: TeamsBlueprint | null): boolean {
  const pick = (teams: TeamsBlueprint | null) => ({
    templates: teams?.templates ?? null,
    taskKinds: teams?.taskKinds ?? null,
    caps: teams?.caps ?? null,
    launchProfiles: teams?.launchProfiles ?? null,
    deadlines: teams?.deadlines ?? null,
  })
  return canonical(pick(previous)) !== canonical(pick(target))
}

function holdsStructureAuthority(teams: TeamsBlueprint | null, role: string): boolean {
  const permission = teams?.permissions[role]
  if (!permission) return false
  return Boolean(permission.compose) || Boolean(permission.scale) || permission.retireOwn !== 'none' ||
    permission.mayAssign || permission.mayDispatch
}

/** Audit-only: does the change add, remove, or do both? Never affects who is fenced. */
function direction(before: unknown, after: unknown): FenceClassification {
  const previous = entries(before)
  const next = entries(after)
  const added = [...next].filter(entry => !previous.has(entry))
  const removed = [...previous].filter(entry => !next.has(entry))
  if (added.length && !removed.length) return 'widening'
  if (removed.length && !added.length) return 'narrowing'
  return 'mixed'
}
function entries(value: unknown): ReadonlySet<string> {
  if (value === null || value === undefined) return new Set()
  if (Array.isArray(value)) return new Set(value.map(item => canonical(item)))
  if (typeof value === 'object')
    return new Set(Object.entries(value as Record<string, unknown>).map(([key, item]) => key + '=' + canonical(item)))
  return new Set([canonical(value)])
}
