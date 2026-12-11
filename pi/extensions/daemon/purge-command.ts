import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { RcBackground } from "./background.ts";

/** Registers `/daemon-purge`, the manual force purge of detached,
 *  model-idle hosted sessions. */
export class PurgeCommand {
	constructor(
		private readonly pi: ExtensionAPI,
		private readonly app: RcBackground,
	) {}

	register(): void {
		this.pi.registerCommand("daemon-purge", {
			description:
				"Stop detached, model-idle hosted sessions and keep their " +
				"conversations (the manual counterpart to the automatic reap)",
			handler: async (_args, ctx) => {
				try {
					const purged = await this.app.purgeIdleSessions();
					if (purged.length === 0) {
						ctx?.ui?.notify?.(
							"No detached, model-idle hosted sessions to stop.",
							"info");
						return;
					}
					ctx?.ui?.notify?.(
						`Purged ${purged.length} idle ` +
							`session${purged.length > 1 ? "s" : ""}: ` +
							purged.join(", "),
						"info");
				} catch (err) {
					ctx?.ui?.notify?.(
						"Daemon purge failed: " +
							(err instanceof Error ? err.message : String(err)),
						"warning");
				}
			},
		});
	}
}
