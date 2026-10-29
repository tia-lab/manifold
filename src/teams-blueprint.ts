import { digest } from './policy.ts'
import type { Manifest } from './types/policy.ts'
import { ManifoldError, requireThat } from './errors.ts'
import { TeamsBlueprintSchema } from './types/org.ts'
import type {
	TeamsBlueprint,
	Bounds,
	MemberSlot,
	ResolvedTemplate,
	RetirePolicy,
	TemplateDefinition,
	Topology
} from './types/org.ts'

const MAX_DEPTH = 3
const memo = new WeakMap<TeamsBlueprint, Map<string, ResolvedTemplate>>()

function baseBounds(bounds: Partial<Bounds> | undefined): Bounds {
	requireThat(
		bounds?.minMembers !== undefined &&
			bounds.maxMembers !== undefined &&
			bounds.maxConcurrentAssignments !== undefined,
		'INVALID_REQUEST',
		'A base template requires complete bounds.'
	)
	return {
		minMembers: bounds.minMembers,
		maxMembers: bounds.maxMembers,
		maxConcurrentAssignments: bounds.maxConcurrentAssignments
	}
}
function baseRetire(retire: Partial<RetirePolicy> | undefined): RetirePolicy {
	requireThat(
		retire?.mode,
		'INVALID_REQUEST',
		'A base template requires a retire policy.'
	)
	return retire.idleAfterMs === undefined
		? { mode: retire.mode }
		: { mode: retire.mode, idleAfterMs: retire.idleAfterMs }
}
export function validateTopology(
	topology: Topology,
	slots: MemberSlot[],
	capRounds: number
): void {
	requireThat(
		topology.mode !== 'mesh' || topology.convergerRole,
		'INVALID_REQUEST',
		'Mesh topology requires an explicit convergerRole.'
	)
	requireThat(
		topology.mode !== 'hub' || topology.convergerRole,
		'INVALID_REQUEST',
		'Hub topology requires an explicit convergerRole.'
	)
	// Effective topology descends exactly one level, so a nested phase would be accepted
	// and then silently ignored; refuse it instead of storing an inert decision rule.
	requireThat(
		!topology.phases || Object.values(topology.phases).every((phase) => !phase.phases),
		'INVALID_REQUEST',
		'A phase topology cannot declare nested phases.'
	)
	if (topology.convergerRole) {
		requireThat(
			slots.some((slot) => slot.role === topology.convergerRole),
			'INVALID_REQUEST',
			'Topology convergerRole must be a declared member slot.'
		)
	}
	requireThat(
		topology.rounds === undefined || topology.rounds <= capRounds,
		'INVALID_REQUEST',
		'Topology rounds exceed the blueprint mesh cap.'
	)
	for (const phase of Object.values(topology.phases ?? {}))
		validateTopology(phase, slots, capRounds)
}
function validateHubAssignability(
	teamsBlueprint: TeamsBlueprint,
	topology: Topology,
	slots: MemberSlot[]
): void {
	if (topology.mode === 'hub') {
		const converger = topology.convergerRole
		requireThat(
			converger,
			'INVALID_REQUEST',
			'Hub topology requires an explicit convergerRole.'
		)
		requireThat(
			teamsBlueprint.permissions[converger!]?.mayAssign === true,
			'INVALID_REQUEST',
			'Hub converger role ' + converger + ' must have mayAssign=true; otherwise reported work can never be finalized.'
		)
	}
	for (const phase of Object.values(topology.phases ?? {}))
		validateHubAssignability(teamsBlueprint, phase, slots)
}
function mergeTemplate(
	teamsBlueprint: TeamsBlueprint,
	id: string,
	trail: string[]
): ResolvedTemplate {
	requireThat(
		!trail.includes(id),
		'INVALID_REQUEST',
		'Template inheritance cycle.'
	)
	requireThat(
		trail.length < MAX_DEPTH,
		'INVALID_REQUEST',
		'Template inheritance depth exceeds 3.'
	)
	const definition: TemplateDefinition | undefined = teamsBlueprint.templates[id]
	requireThat(definition, 'INVALID_REQUEST', 'Unknown template reference.')
	const parent = definition.extends
		? mergeTemplate(teamsBlueprint, definition.extends, [...trail, id])
		: undefined
	const bounds = parent ? { ...parent.bounds } : baseBounds(definition.bounds)
	if (definition.bounds?.minMembers !== undefined) {
		requireThat(
			!parent || definition.bounds.minMembers >= parent.bounds.minMembers,
			'INVALID_REQUEST',
			'Template inheritance cannot weaken minMembers.'
		)
		bounds.minMembers = definition.bounds.minMembers
	}
	if (definition.bounds?.maxMembers !== undefined) {
		requireThat(
			!parent || definition.bounds.maxMembers <= parent.bounds.maxMembers,
			'INVALID_REQUEST',
			'Template inheritance cannot weaken maxMembers.'
		)
		bounds.maxMembers = definition.bounds.maxMembers
	}
	if (definition.bounds?.maxConcurrentAssignments !== undefined) {
		requireThat(
			!parent ||
				definition.bounds.maxConcurrentAssignments <=
					parent.bounds.maxConcurrentAssignments,
			'INVALID_REQUEST',
			'Template inheritance cannot weaken maxConcurrentAssignments.'
		)
		bounds.maxConcurrentAssignments = definition.bounds.maxConcurrentAssignments
	}
	requireThat(
		bounds.minMembers <= bounds.maxMembers,
		'INVALID_REQUEST',
		'Template bounds are inconsistent.'
	)
	const slots = definition.memberSlots ?? parent?.memberSlots
	const topology = definition.topology ?? parent?.topology
	const retire = definition.retirePolicy ?? parent?.retirePolicy
	requireThat(
		slots?.length,
		'INVALID_REQUEST',
		'A template requires member slots.'
	)
	requireThat(topology, 'INVALID_REQUEST', 'A template requires a topology.')
	const resolvedRetire = parent ? { ...parent.retirePolicy } : baseRetire(retire)
	if (definition.retirePolicy?.mode !== undefined) {
		requireThat(
			!parent ||
				parent.retirePolicy.mode === 'idle' ||
				definition.retirePolicy.mode === 'owner',
			'INVALID_REQUEST',
			'Template inheritance cannot weaken owner retire policy.'
		)
		resolvedRetire.mode = definition.retirePolicy.mode
	}
	if (definition.retirePolicy?.idleAfterMs !== undefined)
		resolvedRetire.idleAfterMs = definition.retirePolicy.idleAfterMs
	const acceptedTaskKinds =
		definition.acceptedTaskKinds ?? parent?.acceptedTaskKinds ?? []
	// maxCount is the per-role expansion ceiling: it may exceed the declared count but
	// never fall below it. The template only has to be able to reach its own minimum.
	for (const slot of slots)
		requireThat(slot.maxCount === undefined || slot.maxCount >= slot.count, 'INVALID_REQUEST',
			'Role maxCount cannot be below its declared count.')
	// Launch profiles are selected by role, not by slot. Multiple slots for one role
	// must therefore agree; otherwise the first slot silently controls every member.
	const roleProfiles = new Map<string, string | undefined>()
	for (const slot of slots) {
		if (!roleProfiles.has(slot.role)) roleProfiles.set(slot.role, slot.profile)
		else requireThat(roleProfiles.get(slot.role) === slot.profile, 'INVALID_REQUEST',
			'Template role ' + slot.role + ' has conflicting launch profiles across its slots.')
	}
	const slotCeiling = slots.reduce((sum, slot) => sum + (slot.maxCount ?? slot.count), 0)
	requireThat(slotCeiling >= bounds.minMembers, 'INVALID_REQUEST',
		'Template member slots cannot reach its minimum size.')
	validateTopology(topology, slots, teamsBlueprint.caps.meshMaxRounds)
	validateHubAssignability(teamsBlueprint, topology, slots)
	return {
		id,
		...(definition.extends ? { extends: definition.extends } : {}),
		memberSlots: slots,
		topology,
		bounds,
		acceptedTaskKinds,
		retirePolicy: resolvedRetire,
		room: definition.room ?? parent?.room ?? 'optional'
	}
}
export function resolveTemplates(
	teamsBlueprint: TeamsBlueprint
): Map<string, ResolvedTemplate> {
	const cached = memo.get(teamsBlueprint)
	if (cached) return cached
	const resolved = new Map<string, ResolvedTemplate>()
	for (const id of Object.keys(teamsBlueprint.templates))
		resolved.set(id, mergeTemplate(teamsBlueprint, id, []))
	for (const [kind, task] of Object.entries(teamsBlueprint.taskKinds)) {
		const template = resolved.get(task.template)
		requireThat(
			template,
			'INVALID_REQUEST',
			'Task kind references an unknown template.'
		)
		requireThat(
			template.acceptedTaskKinds.includes(kind),
			'INVALID_REQUEST',
			'Task kind must be accepted by its dispatchable template.'
		)
	}
	for (const [role, permission] of Object.entries(teamsBlueprint.permissions)) {
		for (const template of [...(permission.compose?.templates ?? []), ...(permission.scale?.templates ?? [])])
			requireThat(
				resolved.has(template),
				'INVALID_REQUEST',
				'Permission references an unknown template for role ' + role + '.'
			)
	}
	memo.set(teamsBlueprint, resolved)
	return resolved
}
export function validateTeamsBlueprint(input: unknown): TeamsBlueprint {
	try {
		const teamsBlueprint = TeamsBlueprintSchema.parse(input)
		resolveTemplates(teamsBlueprint)
		return teamsBlueprint
	} catch (error) {
		if (error instanceof ManifoldError) throw error
		throw new ManifoldError('INVALID_REQUEST', 'Invalid owner blueprint.')
	}
}
export function validateTeamsBlueprintPolicy(
	teamsBlueprint: TeamsBlueprint,
	policy: Manifest
): void {
	for (const role of Object.keys(teamsBlueprint.permissions))
		requireThat(
			Object.hasOwn(policy.roles, role),
			'INVALID_REQUEST',
			'Blueprint permission references an undeclared project role.'
		)
}
export function teamsBlueprintDigest(teamsBlueprint: TeamsBlueprint | undefined): string {
	return teamsBlueprint ? digest(teamsBlueprint) : ''
}
export function resolveTemplate(
	teamsBlueprint: TeamsBlueprint,
	id: string
): ResolvedTemplate {
	const template = resolveTemplates(teamsBlueprint).get(id)
	requireThat(template, 'INVALID_REQUEST', 'Unknown template: ' + id + '.')
	return template
}
export function taskTemplate(
	teamsBlueprint: TeamsBlueprint,
	kind: string
): ResolvedTemplate {
	const task = teamsBlueprint.taskKinds[kind]
	requireThat(task, 'INVALID_REQUEST', 'Unknown task kind: ' + kind + '.')
	const template = resolveTemplate(teamsBlueprint, task.template)
	requireThat(
		template.acceptedTaskKinds.includes(kind),
		'INVALID_REQUEST',
		'Task kind is not accepted by its template.'
	)
	return template
}
export function effectiveTopology(
	topology: Topology,
	...phases: string[]
): Topology {
	for (const phase of phases) {
		const override = topology.phases?.[phase]
		if (override) return override
	}
	return topology
}
export function teamsBlueprintSummary(teamsBlueprint: TeamsBlueprint) {
	const templates = [...resolveTemplates(teamsBlueprint).values()]
		.sort((a, b) => (a.id < b.id ? -1 : 1))
		.map((template) => ({
			id: template.id,
			extends: template.extends ?? null,
			memberSlots: template.memberSlots,
			topology: template.topology,
			bounds: template.bounds,
			acceptedTaskKinds: template.acceptedTaskKinds,
			retirePolicy: template.retirePolicy,
			room: template.room
		}))
	return {
		version: teamsBlueprint.version,
		digest: teamsBlueprintDigest(teamsBlueprint),
		templates,
		taskKinds: Object.entries(teamsBlueprint.taskKinds)
			.map(([kind, value]) => ({ kind, ...value }))
			.sort((a, b) => (a.kind < b.kind ? -1 : 1)),
		caps: teamsBlueprint.caps,
		launchProfiles: Object.keys(teamsBlueprint.launchProfiles ?? {}).sort()
	}
}
