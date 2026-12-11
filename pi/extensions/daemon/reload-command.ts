import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { RunStatePublisher } from "../session-state/publisher.ts";
import type { RcBackground } from "./background.ts";
import { commandArgs } from "./command-args.ts";
import { RuntimeLayout } from "./paths.ts";
import { HostedReloadWatcher } from "./reload-watcher.ts";

/** Owns the daemon's reload signal and the `daemon-reload` entrypoint. */
export class ReloadCommand {
	private readonly watcher: HostedReloadWatcher;

	constructor(
		private readonly pi: ExtensionAPI,
		private readonly app: RcBackground,
	) {
		this.watcher = new HostedReloadWatcher(
			new RuntimeLayout().reloadSignalDir(),
			(token) => this.queue(token));
	}

	/** Watch for the daemon's reload signal for the lifetime of the
	 *  session runtime; session_shutdown tears it down so a reload or
	 *  session switch never leaks a watcher. */
	watch(): void {
		this.pi.on("session_start", async () => {
			// A quit stops publishing for the session it guarded, not for
			// the process: if pi starts another runtime here, it must be
			// visible.
			RunStatePublisher.shared.resume();
			this.watcher.start();
		});
		this.pi.on("session_shutdown", async () => {
			this.watcher.stop();
		});
	}

	/** Register the reload entrypoint queued by the signal watcher. With a
	 *  fresh pending signal this is terminal per pi's ctx.reload()
	 *  contract: consume the signal (so the daemon counts the round as
	 *  consumed), then run the same flow as /reload and stop. Manual
	 *  invocation (no pending signal) restarts the daemon instead: an
	 *  in-place reload would be inert, while a restart adopts a newly
	 *  installed pi-daemon build. */
	register(): void {
		this.pi.registerCommand("daemon-reload", {
			description:
				"Reload resources on the daemon's signal; without a pending signal, restart the pi-daemon to adopt a newly installed build (the systemd user unit where it exists, a stop and start on Windows, and by hand elsewhere)",
			handler: async (args, ctx) => {
				// " --signal <round>" is the watcher's own invocation, and it
				// is terminal whatever consumption answers: once the daemon
				// has taken the request back it typed the command itself, so
				// this queued copy must never fall through to the restart
				// below.
				const signal = /^--signal\s+(\S+)$/.exec(commandArgs(args));
				if (signal) {
					if (this.watcher.consume(signal[1])) await ctx.reload();
					return;
				}
				// Manual invocation: restart the daemon along the path the
				// host actually manages, so a newly installed build is
				// adopted. A service manager that owns the daemon (POSIX with
				// the unit installed) is what restarts it, and Windows
				// restarts it through the supervisor, which respawns the
				// stopped daemon. A POSIX host without the unit has no such
				// path: no installed supervisor re-adopts a detached
				// successor, so the operator stops and starts the daemon
				// itself. No path respawns a session: the kept registry is
				// what a later attach resumes from, so this window's viewers
				// must reattach.
				const managed = await this.app.managesDaemon()
					.catch(() => false);
				if (!managed) {
					ctx?.ui?.notify?.(
						"This host keeps no service manager for the daemon, so a " +
							"reload cannot restart it. Run `pi-rc daemon-stop` and " +
							"then `pi-rc daemon-start` outside this session.",
						"warning",
					);
					return;
				}
				try {
					await this.app.restartService();
				} catch (err) {
					ctx?.ui?.notify?.(
						"Daemon restart failed (" +
							(err instanceof Error ? err.message : String(err)) +
							"); this session keeps running.",
						"warning",
					);
				}
			},
		});
	}

	/** Queue the command for one round token. The command carries its
	 *  round, so a queued copy can never answer a later one.
	 *  expandPromptTemplates dispatches extension commands: a bare slash
	 *  message would otherwise be submitted as a plain user prompt instead
	 *  of running it. */
	private queue(token: string): void {
		try {
			this.pi.sendUserMessage(`/daemon-reload --signal ${token}`, {
				deliverAs: "followUp",
				expandPromptTemplates: true,
			});
		} catch {
			// Delivery unavailable: the signal file stays on disk and the
			// daemon falls back to typing /reload into the PTY.
		}
	}
}
