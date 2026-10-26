import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { requireThat, safeError } from '../../errors.ts'
import { projectRoot } from '../../policy.ts'
import { PROFILE_HELP, runProfileCommand } from './runner.ts'

export { runProfileCommand } from './runner.ts'
export type { ProfileCommandContext, ProfileCommandResult } from './runner.ts'
export { PROFILE_COMMANDS, PROFILE_HELP } from './runner.ts'

/**
 * Called by the main Manifold extension from the closure that owns the live
 * binding. This module never registers itself as a second extension.
 */
export function registerProfileCommand(pi: ExtensionAPI, hasLiveBinding: () => boolean): void {
	pi.registerCommand('manifold-profile', {
		description: 'Operator-only profile catalog: ' + PROFILE_HELP,
		handler: async (args, ctx) => {
			try {
				requireThat(ctx.isProjectTrusted(), 'DENIED', 'Project trust is required before profile commands.')
				const flagRoot = pi.getFlag('manifold-root')
				const root = projectRoot(typeof flagRoot === 'string' ? flagRoot : ctx.cwd)
				const result = await runProfileCommand(root, args, {
					trusted: true,
					liveBinding: hasLiveBinding() || Boolean(pi.getFlag('manifold-agent'))
				})
				ctx.ui.notify(JSON.stringify(result), 'info')
			} catch (error) {
				throw safeError(error)
			}
		}
	})
}
