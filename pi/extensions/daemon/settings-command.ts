import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { DaemonSettingsPresenter } from "../settings/presenter.ts";

/** Registers `/daemon-settings`, the settings dock. */
export class SettingsCommand {
	constructor(private readonly pi: ExtensionAPI) {}

	register(): void {
		this.pi.registerCommand("daemon-settings", {
			description: "Edit pi-daemon settings",
			handler: async (args, ctx) => {
				const presenter = new DaemonSettingsPresenter();
				const ui = ctx.ui;
				const argument = String(args ?? "").trim().toLowerCase();
				if (argument === "restore" || argument === "reset") {
					presenter.restoreDefaults(ui?.notify
						? (message, kind) => ui.notify(message, kind)
						: undefined);
					return;
				}
				try {
					await presenter.present(ui, ctx.mode, (id, value) => {
						const outcome = presenter.apply(id, value);
						if ("error" in outcome) {
							ctx.ui?.notify?.(outcome.error, "error");
							return;
						}
						ctx.ui?.notify?.(
							`Saved ${outcome.label}.`, "info");
					});
				} catch {
					console.error("pi-daemon: could not render settings");
				}
			},
		});
	}
}
