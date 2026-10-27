import { requireThat } from '../../errors.ts'
import { projectRoot } from '../../policy.ts'
import { withOperatorLock } from '../lock.ts'
import { deleteJournal, readJournal, recoverJournal } from './journal.ts'
import { gcCommand } from './maintenance.ts'
import {
	addCommand, cloneCommand, removeCommand, switchCommand, updateCommand, useCommand,
} from './profiles.ts'
import { PROFILE_COMMANDS, invalid, parseArgs, sourceFromArgument } from './shared.ts'
import type { ProfileCommandContext, ProfileCommandResult } from './shared.ts'
import { readLock, readProject } from './state.ts'
import { statusCommand } from './status.ts'

export { PROFILE_COMMANDS, PROFILE_HELP } from './shared.ts'
export type { ProfileCommandContext, ProfileCommandResult } from './shared.ts'

const INLINE_CATALOG =
	'Inline project.json has no profile catalog; edit project.json directly.'

export async function runProfileCommand(
	rootInput: string,
	input: string | { command: string; args?: string[] },
	context: ProfileCommandContext
): Promise<ProfileCommandResult> {
	requireThat(context.trusted, 'DENIED', 'Project trust is required before profile commands.')
	const root = projectRoot(rootInput)
	const tokens = typeof input === 'string' ? parseArgs(input) : [input.command, ...(input.args ?? [])]
	const command = tokens[0]
	const args = tokens.slice(1)
	requireThat(command, 'INVALID_REQUEST', 'Use /manifold-profile <command>.')
	requireThat((PROFILE_COMMANDS as readonly string[]).includes(command), 'INVALID_REQUEST',
		'Unknown profile command: ' + command + '.')
	if (command === 'status') return statusCommand(root, args[0])
	const project = readProject(root)
	if (command === 'gc') {
		requireThat(args.length === 0, 'INVALID_REQUEST', 'gc takes no arguments.')
		return withOperatorLock(root, 'manifold-profile gc', async () => gcCommand(root, args))
	}
	requireThat(project.kind === 'reference', 'INVALID_REQUEST', INLINE_CATALOG)
	if (command === 'recover') {
		requireThat(args.length === 0, 'INVALID_REQUEST', 'recover takes no arguments.')
		return withOperatorLock(root, 'manifold-profile recover', async () => {
			const pending = readJournal(root)
			if (!pending) return { ok: true, command, action: 'none' }
			const action = recoverJournal(root, pending)
			deleteJournal(root)
			return { ok: true, command, action }
		})
	}
	return withOperatorLock(root, 'manifold-profile ' + command, async () => {
		requireThat(!readJournal(root), 'CONFLICT',
			'A profile journal already exists; run /manifold-profile recover.')
		const current = readProject(root)
		requireThat(current.kind === 'reference', 'INVALID_REQUEST', INLINE_CATALOG)
		requireThat(!context.liveBinding, 'CONFLICT',
			'Profile changes require no live session binding; stop the session before changing profiles.')
		const pointer = current.pointer
		const lock = readLock(root)
		if (command === 'add') {
			requireThat(args.length === 3, 'INVALID_REQUEST', 'add NAME SOURCE VERSION requires three arguments.')
			return addCommand(root, pointer, lock, args[0], sourceFromArgument(args[1]), args[2], context)
		}
		if (command === 'update') {
			requireThat(args.length === 1 || args.length === 2, 'INVALID_REQUEST', 'update NAME [VERSION].')
			return updateCommand(root, pointer, lock, args[0], args[1], context)
		}
		if (command === 'use' || command === 'switch' || command === 'clone' || command === 'remove') {
			requireThat(args.length === 1, 'INVALID_REQUEST', command.toUpperCase() + ' NAME requires one profile name.')
			if (command === 'use') return useCommand(root, pointer, lock, args[0])
			if (command === 'switch') return switchCommand(root, pointer, lock, args[0])
			if (command === 'clone') return cloneCommand(root, pointer, lock, args[0])
			return removeCommand(root, pointer, lock, args[0])
		}
		throw invalid('Unknown profile command: ' + command + '.')
	})
}
