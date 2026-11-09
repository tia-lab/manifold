import { requireThat } from '../../errors.ts'
import { canonical, digest, findAgent } from '../../policy.ts'
import { GrantScopeSchema, MemberGrantViewSchema } from '../../types/org.ts'
import type { GrantCapability, GrantScope, MemberGrantView, Permission } from '../../types/org.ts'
import type { Request } from '../../types/protocol.ts'
import type { Database } from '../database.ts'
import type { OrgCore } from './core.ts'

// Pillar 2 (§2.5, §2.6): per-member permission grants. A grant is a durable permission DELTA
// read at permission-check time, so re-permissioning one member needs no rebind and no restart:
//
//   effectivePermission(agent, role) = blueprintPermission(role)  ∪  activeGrants(agent)
//
// The union is monotonic: it can only ADD. A blueprint capability is never removed or weakened
// by a grant, so "may role X do Y" still has exactly one owner for removal (the blueprint, which
// is fenced) and one for addition (a grant, which is durable state read per operation).
//
// Nobody delegates authority they lack: only the owner, or an actor whose EFFECTIVE permission
// already holds the capability AND who created the target's team, may grant it.

const GRANT_CAP = 16
const LIVE_TEAMS = "('proposed','forming','active','draining')"
const BOOLEAN_CAPABILITIES: ReadonlySet<GrantCapability> =
  new Set(['mayAssign', 'mayDispatch', 'readProjectAssignments', 'canInterrupt'])

/** The permission a role has with no blueprint entry: exactly PermissionSchema's defaults. */
const NO_PERMISSION: Permission = {
  mayAssign: false, mayDispatch: false, retireOwn: 'none', readProjectAssignments: false, canInterrupt: false }

export interface ActiveGrant {
  readonly capability: GrantCapability
  readonly scope: GrantScope | null
  readonly expiresAt: number | null
}

/** Non-revoked and non-expired rows. Durable state, so it applies on the very next check. */
export function activeGrants(database: Database, agent: string, now = Date.now()): ActiveGrant[] {
  const rows = database.all('SELECT capability, scope_json, expires_at FROM member_grants' +
    ' WHERE agent=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) ORDER BY capability, scope_json',
    agent, now) as Array<{ capability?: string; scope_json?: string; expires_at?: number | null }>
  return rows.map(row => ({
    capability: String(row.capability) as GrantCapability,
    scope: parseScope(String(row.scope_json ?? '')),
    expiresAt: row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at),
  }))
}

export function scopeJsonOf(scope: GrantScope | null): string {
  return scope === null ? '' : canonical(scope)
}
function parseScope(text: string): GrantScope | null {
  if (text === '') return null
  const parsed = GrantScopeSchema.safeParse(JSON.parse(text))
  requireThat(parsed.success, 'STORAGE_UNAVAILABLE', 'Corrupt member grant scope; preserve history.')
  return parsed.data
}

/**
 * The monotonic union. Templates and scopes are merged, never replaced, so a grant can only
 * widen what the blueprint already allows and can never subtract from it.
 */
export function effectivePermission(blueprint: Permission | undefined, grants: readonly ActiveGrant[]): Permission {
  const base = blueprint ?? NO_PERMISSION
  const effective: Permission = { ...base }
  const granted = (capability: GrantCapability) => grants.some(grant => grant.capability === capability)
  const templatesOf = (capability: GrantCapability) => grants
    .filter(grant => grant.capability === capability)
    .flatMap(grant => (grant.scope !== null && typeof grant.scope === 'object' ? grant.scope.templates : []))
  if (granted('mayAssign')) effective.mayAssign = true
  if (granted('mayDispatch')) effective.mayDispatch = true
  if (granted('readProjectAssignments')) effective.readProjectAssignments = true
  if (granted('canInterrupt')) effective.canInterrupt = true
  const compose = [...new Set([...(base.compose?.templates ?? []), ...templatesOf('compose')])]
  if (compose.length) effective.compose = { ...(base.compose ?? {}), templates: compose }
  const scale = [...new Set([...(base.scale?.templates ?? []), ...templatesOf('scale')])]
  if (scale.length) {
    const widened = grants.some(grant => grant.capability === 'scale' && grant.scope !== null &&
      typeof grant.scope === 'object' && 'scope' in grant.scope && grant.scope.scope === 'all')
    effective.scale = { templates: scale, scope: base.scale?.scope === 'all' || widened ? 'all' : 'own' }
  }
  // retireOwn may only ever be granted as 'own', so 'all' can only come from the blueprint.
  if (effective.retireOwn === 'none' && granted('retireOwn')) effective.retireOwn = 'own'
  return effective
}

/** Does an effective permission already hold this capability, at (at least) this scope? */
export function holds(effective: Permission, capability: GrantCapability, scope: GrantScope | null): boolean {
  if (capability === 'mayAssign') return effective.mayAssign
  if (capability === 'mayDispatch') return effective.mayDispatch
  if (capability === 'readProjectAssignments') return effective.readProjectAssignments
  if (capability === 'canInterrupt') return effective.canInterrupt
  if (capability === 'retireOwn') return effective.retireOwn !== 'none'
  if (scope === null || typeof scope !== 'object') return false
  const templates = scope.templates
  if (capability === 'compose') return Boolean(effective.compose) && templates.every(t => effective.compose!.templates.includes(t))
  const scale = effective.scale
  if (!scale) return false
  const wantsAll = 'scope' in scope && scope.scope === 'all'
  if (wantsAll && scale.scope !== 'all') return false
  return templates.every(t => scale.templates.includes(t))
}

/** §2.5 grantor authority: the owner, or an actor holding the capability who created the team. */
export function requireGrantor(host: OrgCore, actor: string, target: string, capability: GrantCapability,
  scope: GrantScope | null): void {
  findAgent(host.policy, target)
  if (host.isOwner(actor)) return
  requireThat(holds(host.effectivePermissionOf(actor), capability, scope), 'DENIED',
    'Only the owner, or an actor whose effective permission already holds ' + capability +
    ', may grant it; nobody delegates authority they lack.')
  requireThat(ownsTeamOf(host, actor, target), 'DENIED',
    'A non-owner may grant only to a member of a team it created; ' + actor + ' did not create the team of ' + target + '.')
}

function ownsTeamOf(host: OrgCore, actor: string, target: string): boolean {
  const declared = findAgent(host.policy, target).team
  if (host.database.get('SELECT 1 AS ok FROM teams WHERE id=? AND created_by=? AND state IN ' + LIVE_TEAMS, declared, actor))
    return true
  return Boolean(host.database.get('SELECT 1 AS ok FROM team_members m JOIN teams t ON t.id=m.team' +
    ' WHERE m.agent=? AND m.left_at IS NULL AND t.created_by=? AND t.state IN ' + LIVE_TEAMS + ' LIMIT 1', target, actor))
}

/** Normalize and validate the requested scope for one capability. */
export function resolveScope(capability: GrantCapability, raw: unknown): GrantScope | null {
  if (BOOLEAN_CAPABILITIES.has(capability)) {
    requireThat(raw === undefined, 'INVALID_REQUEST', 'Capability ' + capability + ' takes no scope.')
    return null
  }
  if (capability === 'retireOwn') {
    requireThat(raw === undefined || raw === 'own', 'INVALID_REQUEST',
      'retireOwn may be granted only with own scope, never all: an all grant would retire another principal\'s team.')
    return 'own'
  }
  const parsed = GrantScopeSchema.safeParse(raw)
  requireThat(parsed.success, 'INVALID_REQUEST',
    'Capability ' + capability + ' needs a scope, for example {"templates":["pipeline"]}.')
  const value = parsed.data
  requireThat(typeof value === 'object', 'INVALID_REQUEST',
    'Capability ' + capability + ' needs a scope with templates, not a scope name.')
  if (capability === 'compose') {
    requireThat(!('scope' in value), 'INVALID_REQUEST', 'compose takes templates only; own/all belongs to scale.')
    return { templates: value.templates }
  }
  return { templates: value.templates, scope: 'scope' in value ? value.scope : 'own' }
}

function templatesIn(scope: GrantScope | null): string[] {
  return scope !== null && typeof scope === 'object' ? scope.templates : []
}

function view(request: { agent: string }, capability: GrantCapability, scope: GrantScope | null,
  expiresAt: number | undefined): MemberGrantView {
  return MemberGrantViewSchema.parse({
    agent: request.agent, capability, scope, expiresAt: expiresAt === undefined ? null : expiresAt,
  })
}

export function grant(host: OrgCore, actor: string, request: Extract<Request, { op: 'member.grant' }>) {
  const capability = request.capability
  const scope = resolveScope(capability, request.scope)
  return host.mutate(actor, request, () => requireGrantor(host, actor, request.agent, capability, scope), () => {
    for (const template of templatesIn(scope))
      requireThat(host.teamsBlueprint?.templates[template], 'INVALID_REQUEST',
        'Unknown template ' + template + '; a grant may only name templates the active blueprint declares.')
    const blueprint = host.blueprintPermissionOf(request.agent)
    const active = activeGrants(host.database, request.agent)
    const scopeJson = scopeJsonOf(scope)
    requireThat(!active.some(grant => grant.capability === capability && scopeJsonOf(grant.scope) === scopeJson), 'CONFLICT',
      'An active grant already gives ' + capability + ' to ' + request.agent + '; revoke it before granting again.')
    const before = effectivePermission(blueprint, active)
    const after = effectivePermission(blueprint, [...active, { capability, scope, expiresAt: request.expiresAt ?? null }])
    requireThat(canonical(before) !== canonical(after), 'CONFLICT',
      "Role '" + host.agentRole(request.agent) + "' already has " + capability +
      ' from the blueprint; a grant may only add a capability the blueprint does not give.')
    const now = Date.now()
    requireThat(request.expiresAt === undefined || request.expiresAt > now, 'INVALID_REQUEST',
      'Grant expiry must be in the future.')
    requireThat(active.length < GRANT_CAP, 'LIMIT', 'Active grant cap reached for this agent (' + GRANT_CAP + ').')
    host.database.run('INSERT INTO member_grants(agent,capability,scope_json,granted_by,granted_at,expires_at,revoked_at,request_id)' +
      ' VALUES(?,?,?,?,?,?,NULL,?) ON CONFLICT(agent,capability,scope_json) DO UPDATE SET granted_by=excluded.granted_by,' +
      ' granted_at=excluded.granted_at, expires_at=excluded.expires_at, revoked_at=NULL, request_id=excluded.request_id',
      request.agent, capability, scopeJson, actor, now, request.expiresAt ?? null, request.requestId)
    recordEvent(host, actor, request, 'grant', request.agent, capability, scopeJson, now)
    host.notifyGrant(actor, request.agent, capability, scope, 'grant')
    return { accepted: true as const, op: 'member.grant' as const, id: request.agent + '-' + capability,
      grant: view(request, capability, scope, request.expiresAt) }
  }) as { accepted: true; op: 'member.grant'; id: string; grant: MemberGrantView }
}

export function revoke(host: OrgCore, actor: string, request: Extract<Request, { op: 'member.revoke' }>) {
  const capability = request.capability
  const scope = resolveScope(capability, request.scope)
  return host.mutate(actor, request, () => requireGrantor(host, actor, request.agent, capability, scope), () => {
    const scopeJson = scopeJsonOf(scope)
    const existing = host.database.get('SELECT revoked_at FROM member_grants WHERE agent=? AND capability=? AND scope_json=?',
      request.agent, capability, scopeJson) as { revoked_at?: number | null } | undefined
    requireThat(existing, 'INVALID_REQUEST',
      'No such grant; member.revoke needs the capability and scope the grant was made with.')
    const now = Date.now()
    host.database.run('UPDATE member_grants SET revoked_at=COALESCE(revoked_at,?)' +
      ' WHERE agent=? AND capability=? AND scope_json=?', now, request.agent, capability, scopeJson)
    recordEvent(host, actor, request, 'revoke', request.agent, capability, scopeJson, now)
    const expiry = host.database.get('SELECT expires_at FROM member_grants WHERE agent=? AND capability=? AND scope_json=?',
      request.agent, capability, scopeJson) as { expires_at?: number | null } | undefined
    host.notifyGrant(actor, request.agent, capability, scope, 'revoke')
    return { accepted: true as const, op: 'member.revoke' as const, id: request.agent + '-' + capability,
      grant: view(request, capability, scope, expiry?.expires_at === null || expiry?.expires_at === undefined
        ? undefined : Number(expiry.expires_at)) }
  }) as { accepted: true; op: 'member.revoke'; id: string; grant: MemberGrantView }
}

function recordEvent(host: OrgCore, actor: string, request: { requestId: string }, action: 'grant' | 'revoke',
  agent: string, capability: string, scopeJson: string, at: number): void {
  host.database.run('INSERT INTO member_grant_events(actor,request_id,digest,action,agent,capability,scope_json,at)' +
    ' VALUES(?,?,?,?,?,?,?,?)', actor, request.requestId, digest(request), action, agent, capability, scopeJson, at)
}
