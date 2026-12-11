import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";

import { EndpointResolver } from "../services/discovery.ts";
import { PythonInterpreter } from "./interpreter.ts";
import { RuntimeLayout } from "./paths.ts";
import { ProcessRunner } from "./process-runner.ts";

/** Keeps the background service reachable, choosing the mechanism the
 *  host provides. POSIX with the pi-daemon.service user unit
 *  installed: systemd owns the daemon, so an inactive or failed unit
 *  is started at session start (the fresh daemon's roster newest-wins
 *  converge shuts any stray detached successor down). Where no service
 *  manager owns the daemon — Windows, POSIX without systemd or
 *  without the unit — the detached windowless daemon is spawned when
 *  its endpoint is missing. Best-effort: a failure only costs /bg +
 *  revive, so ensure() never throws; it returns whether it started
 *  something. */
export class DaemonSupervisor {
	private readonly daemonPath: string;
	private readonly platform: string;
	private readonly runner: ProcessRunner;
	private starting = false;

	constructor(
		daemonPath: string = new RuntimeLayout().daemon(),
		platform: string = process.platform,
		runner: ProcessRunner = new ProcessRunner(async () => ({
			code: 1, stdout: "", stderr: "", killed: false,
		})),
	) {
		this.daemonPath = daemonPath;
		this.platform = platform;
		this.runner = runner;
	}

	/** Whether a service manager owns the daemon: the OS-agnostic
	 *  probe behind both the auto-start check and /daemon-reload's path
	 *  choice. POSIX with the pi-daemon.service user unit installed
	 *  returns true; Windows has no service manager and a POSIX host
	 *  without systemd or without the unit answers no, so the detached
	 *  spawn stays the mechanism there. A failed probe (no systemctl,
	 *  no user bus) is treated as "not managed" so an unusual host can
	 *  never break the start. */
	async hasServiceUnit(): Promise<boolean> {
		if (this.platform === "win32") return false;
		try {
			const result = await this.runner.run("systemctl", [
				"--user", "list-unit-files", "--no-legend",
				"pi-daemon.service",
			]);
			return result.code === 0
				&& (result.stdout || "").trim() !== "";
		} catch {
			return false;
		}
	}

	/** Whether the unit is active right now. A failed probe counts as
	 *  not active so the caller falls back to the mechanism the host
	 *  actually provides. */
	private async isServiceActive(): Promise<boolean> {
		try {
			const result = await this.runner.run("systemctl", [
				"--user", "is-active", "pi-daemon.service",
			]);
			return result.code === 0
				&& (result.stdout || "").trim() === "active";
		} catch {
			return false;
		}
	}

	/** Start the user unit through systemd. Throws on failure; ensure()
	 *  swallows it (best-effort), /daemon-reload surfaces it. */
	async startService(): Promise<void> {
		const result = await this.runner.run("systemctl",
			["--user", "start", "pi-daemon.service"]);
		if (result.code !== 0) {
			throw new Error((result.stderr || result.stdout || "").trim()
				|| `systemctl exit ${result.code}`);
		}
	}

	/** Ensure the daemon is reachable, returning whether this call
	 *  started it: the user unit where a service manager owns the
	 *  daemon, the detached spawn where none does. Never throws. */
	async ensure(): Promise<boolean> {
		if (this.platform !== "win32") {
			if (await this.isServiceActive()) return false;
			if (await this.hasServiceUnit()) {
				try {
					await this.startService();
					return true;
				} catch {
					return false;
				}
			}
		}
		return this.ensureDetached();
	}

	/** Spawn the detached windowless daemon (test seam). */
	protected spawnDetached(log: number): any {
		const child = spawn(new PythonInterpreter().windowless(),
			[this.daemonPath], {
				detached: true,
				windowsHide: true,
				stdio: ["ignore", log, log],
			});
		child.unref();
		return child;
	}

	private async ensureDetached(): Promise<boolean> {
		if (existsSync(new EndpointResolver().resolve())) return false;
		if (this.starting) return false;
		this.starting = true;
		try {
			const logDir = new RuntimeLayout().legacyStateDir();
			mkdirSync(logDir, { recursive: true });
			const log = openSync(join(logDir, "daemon.log"), "a");
			try {
				this.spawnDetached(log);
			} finally {
				closeSync(log);
			}
			return true;
		} catch {
			// Best-effort: an unreachable daemon only costs /bg + revive.
			return false;
		} finally {
			this.starting = false;
		}
	}
}
