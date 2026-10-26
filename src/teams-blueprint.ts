import { lstatSync, readFileSync } from 'node:fs'
import { blueprintFile, digest, safePath } from './policy.ts'
import type { Manifest } from './types/policy.ts'
import { ManifoldError, requireThat } from './errors.ts'
import { BlueprintSchema } from './types/org.ts'
import { validateLaunchProfiles } from './herdr.ts'
import type {
	Blueprint,
	Bounds,
	MemberSlot,
	ResolvedTemplate,
	RetirePolicy,
	TemplateDefinition,
	Topology
} from './types/org.ts'

const MAX_BYTES = 131072
const MAX_DEPTH = 3
const memo = new WeakMap<Blueprint, Map<string, ResolvedTemplate>>()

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
function validateTopology(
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
function mergeTemplate(
	blueprint: Blueprint,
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
	const definition: TemplateDefinition | undefined = blueprint.templates[id]
	requireThat(definition, 'INVALID_REQUEST', 'Unknown template reference.')
	const parent = definition.extends
		? mergeTemplate(blueprint, definition.extends, [...trail, id])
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
	const slotCount = slots.reduce((sum, slot) => sum + slot.count, 0)
	requireThat(
		slotCount >= bounds.minMembers && slotCount <= bounds.maxMembers,
		'INVALID_REQUEST',
		'Template member slots must fit its member bounds.'
	)
	validateTopology(topology, slots, blueprint.caps.meshMaxRounds)
	return {
		id,
		...(definition.extends ? { extends: definition.extends } : {}),
		memberSlots: slots,
		topology,
		bounds,
		acceptedTaskKinds,
		retirePolicy: resolvedRetire
	}
}
export function resolveTemplates(
	blueprint: Blueprint
): Map<string, ResolvedTemplate> {
	const cached = memo.get(blueprint)
	if (cached) return cached
	const resolved = new Map<string, ResolvedTemplate>()
	for (const id of Object.keys(blueprint.templates))
		resolved.set(id, mergeTemplate(blueprint, id, []))
	for (const [kind, task] of Object.entries(blueprint.taskKinds)) {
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
	for (const [role, permission] of Object.entries(blueprint.permissions)) {
		for (const template of permission.mayCreateTeam)
			requireThat(
				resolved.has(template),
				'INVALID_REQUEST',
				'Permission references an unknown template for role ' + role + '.'
			)
	}
	memo.set(blueprint, resolved)
	return resolved
}
export function validateBlueprint(input: unknown): Blueprint {
	try {
		const blueprint = BlueprintSchema.parse(input)
		resolveTemplates(blueprint)
		return blueprint
	} catch (error) {
		if (error instanceof ManifoldError) throw error
		throw new ManifoldError('INVALID_REQUEST', 'Invalid owner blueprint.')
	}
}
export function validateBlueprintPolicy(
	blueprint: Blueprint,
	policy: Manifest
): void {
	for (const role of Object.keys(blueprint.permissions))
		requireThat(
			Object.hasOwn(policy.roles, role),
			'INVALID_REQUEST',
			'Blueprint permission references an undeclared project role.'
		)
}
export function loadBlueprint(
	root: string,
	teams: boolean | string
): Blueprint | undefined {
	if (teams === false) return undefined
	const file = teams === true ? blueprintFile(root) : safePath(root, teams)
	const stats = lstatSync(file, { throwIfNoEntry: false })
	requireThat(
		stats !== undefined && stats.isFile() && stats.size <= MAX_BYTES,
		'INVALID_REQUEST',
		'Blueprint must be a regular file of at most 128 KiB.'
	)
	try {
		const blueprint = validateBlueprint(JSON.parse(readFileSync(file, 'utf8')))
		validateLaunchProfiles(root, blueprint)
		return blueprint
	} catch (error) {
		if (error instanceof ManifoldError) throw error
		throw new ManifoldError('INVALID_REQUEST', 'Invalid owner blueprint.')
	}
}
export function blueprintDigest(blueprint: Blueprint | undefined): string {
	return blueprint ? digest(blueprint) : ''
}
export function resolveTemplate(
	blueprint: Blueprint,
	id: string
): ResolvedTemplate {
	const template = resolveTemplates(blueprint).get(id)
	requireThat(template, 'INVALID_REQUEST', 'Unknown template: ' + id + '.')
	return template
}
export function taskTemplate(
	blueprint: Blueprint,
	kind: string
): ResolvedTemplate {
	const task = blueprint.taskKinds[kind]
	requireThat(task, 'INVALID_REQUEST', 'Unknown task kind: ' + kind + '.')
	const template = resolveTemplate(blueprint, task.template)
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
export function blueprintSummary(blueprint: Blueprint) {
	const templates = [...resolveTemplates(blueprint).values()]
		.sort((a, b) => (a.id < b.id ? -1 : 1))
		.map((template) => ({
			id: template.id,
			extends: template.extends ?? null,
			memberSlots: template.memberSlots,
			topology: template.topology,
			bounds: template.bounds,
			acceptedTaskKinds: template.acceptedTaskKinds,
			retirePolicy: template.retirePolicy
		}))
	return {
		version: blueprint.version,
		digest: blueprintDigest(blueprint),
		templates,
		taskKinds: Object.entries(blueprint.taskKinds)
			.map(([kind, value]) => ({ kind, ...value }))
			.sort((a, b) => (a.kind < b.kind ? -1 : 1)),
		caps: blueprint.caps,
		launchProfiles: Object.keys(blueprint.launchProfiles ?? {}).sort()
	}
}
