import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { RcBackground } from "./background.ts";

/** Registers `/bg`, the detach or handover command. */
export class BackgroundCommand {
	constructor(
		private readonly pi: ExtensionAPI,
		private readonly app: RcBackground,
	) {}

	register(): void {
		this.pi.registerCommand("bg", {
			description:
				"Background this session (detach when hosted, hand over to the pi-daemon otherwise)",
			handler: async (_args, ctx) => {
				await this.app.background(ctx);
			},
		});
	}
}
