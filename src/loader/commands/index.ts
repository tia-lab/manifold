import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { requireThat, safeError } from '../../errors.ts'
import { projectRoot } from '../../policy.ts'
import { runProfileCommand } from './runner.ts'
import type { ProfileCommandResult } from './shared.ts'

export { runProfileCommand } from './runner.ts'
export type { ProfileCommandContext, ProfileCommandResult } from './runner.ts'
export { PROFILE_COMMANDS, PROFILE_HELP } from './runner.ts'

/**
 * The one handler behind '/manifold profile'. It reads the live binding through the closure the
 * main extension owns, so this module never registers a second command.
 */
export function createProfileCommand(pi: Pick<ExtensionAPI, 'getFlag'>, hasLiveBinding: () => boolean) {
	return async (args: string, ctx: ExtensionContext, options: { notify?: boolean } = {}): Promise<ProfileCommandResult> => {
		try {
			requireThat(ctx.isProjectTrusted(), 'DENIED', 'Project trust is required before profile commands.')
			const flagRoot = pi.getFlag('manifold-root')
			const root = projectRoot(typeof flagRoot === 'string' ? flagRoot : ctx.cwd)
			const result = await runProfileCommand(root, args, {
				trusted: true,
				liveBinding: hasLiveBinding() || Boolean(pi.getFlag('manifold-agent'))
			})
			if (options.notify !== false) ctx.ui.notify(JSON.stringify(result), 'info')
			return result
		} catch (error) {
			throw safeError(error)
		}
	}
}
