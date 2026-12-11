/**
 * pi-daemon extension entry point, split into the owners under daemon/.
 * The composition and event order move here as each owner lands.
 */

import { rmSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DaemonSettingsPresenter } from "./settings/presenter.ts";
import { RcBackground } from "./daemon/background.ts";
import { CommsSurface } from "./daemon/comms-surface.ts";
import { GcReapCommand } from "./daemon/gc-reap-command.ts";
import { settledAborted } from "./daemon/gc-reap.ts";
import { stateHome } from "./daemon/paths.ts";
import { ReloadCommand } from "./daemon/reload-command.ts";

export { RcBackground } from "./daemon/background.ts";
export { commandArgs } from "./daemon/command-args.ts";
export { GcReapWatcher } from "./daemon/gc-reap.ts";
export { settledAborted };
export { HandoverHold } from "./daemon/handover.ts";
export { windowlessCandidates } from "./daemon/interpreter.ts";
export { resolvePiRc, stateHome, reloadSignalDir } from "./daemon/paths.ts";
export { ProcessRunner } from "./daemon/process-runner.ts";
export { HostedReloadWatcher } from "./daemon/reload-watcher.ts";
export { DaemonSupervisor } from "./daemon/supervisor.ts";

export default function (pi: ExtensionAPI) {
	const app = new RcBackground((file, args) => pi.exec(file, args));

	// The daemon's reload signal queues the reload entrypoint; the same
	// command restarts the daemon when invoked manually.
	const reload = new ReloadCommand(pi, app);
	reload.watch();

	// The daemon asks a detached model-idle session to reap itself by
	// writing a per-session request file; the watcher surfaces one turn
	// telling the agent to call the daemon_gc_reap tool, which answers the
	// offer and only then shuts the session down.
	const gcReap = new GcReapCommand(pi, app);
	gcReap.start();
	gcReap.register();

	// Agent comms installs its tools, receiver, gate and release command
	// when the settings enable it.
	new CommsSurface(pi, app).install();

	reload.register();

	pi.registerCommand("bg", {
		description:
			"Background this session (detach when hosted, hand over to the pi-daemon otherwise)",
		handler: async (_args, ctx) => {
			await app.background(ctx);
		},
	});

	// The dock edits the piDaemon namespace of pi's settings file. Every
	// accepted change is written atomically, then reported; a render
	// failure only costs the message and never breaks the session.
	pi.registerCommand("daemon-settings", {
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

	// The manual force purge: the automatic GC reaper only asks detached,
	// model-idle sessions to reap themselves, while this stops every such
	// session immediately, whatever its age and without deleting its
	// conversation. Attached and busy sessions stay; the invoking session
	// is attached, so it is never purged by its own command.
	pi.registerCommand("daemon-purge", {
		description:
			"Stop detached, model-idle hosted sessions and keep their " +
			"conversations (the manual counterpart to the automatic reap)",
		handler: async (_args, ctx) => {
			try {
				const purged = await app.purgeIdleSessions();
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

	// A brand-new session may not have written its file when session_start
	// fires; re-check on the first prompt (and after /fork etc., which fire
	// their own session_start). The announced-file guard keeps repeats
	// free. The first prompt is also where a turn begins: report busy.
	pi.on("session_start", async (_event, ctx) => {
		// Auto-start: wherever the background service is not present at
		// session start — a dead user unit on systemd hosts, a missing
		// endpoint elsewhere — the supervisor brings it up through the
		// mechanism the host provides, and the user is told once.
		if (await app.ensureDaemon()) {
			ctx?.ui?.notify?.(
				"The background pi-daemon was not running; it has been " +
					"started.",
				"info",
			);
		}
		await app.announce(ctx);
		await app.setState("idle", false, ctx);
	});
	// After an in-place /reload (daemon-triggered extension updates) do
	// the reload silently: consume the daemon's diff stamp so a later
	// manual /reload never repeats a stale report, and never tell the
	// agent what changed. The stamp is written by the daemon
	// (extensions_reload) before it types /reload into this session; a
	// manual /reload has no stamp and skips straight out.
	pi.on("session_start", async (event) => {
		if (event.reason !== "reload") return;
		const diffPath = join(stateHome(), "pi-pty-host",
			"extensions-diff.json");
		rmSync(diffPath, { force: true });
	});
	pi.on("before_agent_start", async (_event, ctx) => {
		await app.announce(ctx);
		await app.setState("busy", false, ctx);
	});
	// A run pi starts on its own - a `triggerTurn` message from this
	// extension or the offload one - never reaches before_agent_start; the
	// agent loop itself emits agent_start for every run, whoever started
	// it, so the record is busy from the first moment of any turn. The
	// ledger counts a run only on a real transition, so the user turns that
	// fire both hooks are one run, not two.
	pi.on("agent_start", async (_event, ctx) => {
		await app.setState("busy", false, ctx);
	});
	// A run reports idle only once it has really settled: retries,
	// compaction recovery and queued follow-ups continue the run after
	// agent_end without re-firing before_agent_start, so publishing there
	// would leave a finished-looking state on a session still working.
	// The event itself carries no payload, so the abort has to be read
	// off the run it just finished.
	pi.on("agent_settled", async (_event, ctx) => {
		await app.setState("idle", settledAborted(ctx), ctx);
	});
	pi.on("session_shutdown", async (event) => {
		app.stopPublishing(event?.reason);
	});
	pi.on("session_before_switch", async (event, ctx) => {
		return app.beforeSwitch(event, ctx);
	});
}
