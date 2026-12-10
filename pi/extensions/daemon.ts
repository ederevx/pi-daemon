/**
 * Remote-control backgrounding for Pi.
 *
 * Inside a hosted session (the pi-daemon sets PI_HOSTED and
 * PI_HOSTED_SESSION in every hosted child's env), /bg is an instantaneous
 * detach: it asks the daemon to drop the client bridge (pi-rc detach).
 * The pi process keeps running headless in the daemon until the user exits
 * it or deletes the session through pi's own session manager; reattach
 * with `pi-rc attach`. Extension commands execute immediately, even while
 * the agent is mid-turn, so the detach happens the moment /bg is entered.
 * The daemon drains the detached PTY so that output never stalls the
 * child. No continuation prompt is sent: a backgrounded session simply
 * idles once its in-flight work settles, and the user resumes it by
 * reattaching or starting a fresh `pi`.
 *
 * Outside hosting (non-wrapped starts: pi launched with arguments or
 * anything that bypassed the auto-hosting wrapper), /bg hands the session
 * over to the service: `pi-rc handover --check` asks the daemon for a
 * verdict ("target:<name>" = will host under that name; "hosted:<name>"
 * = already hosted, attach instead), then `pi-rc handover --after-exit`
 * makes the daemon background its own wait-for-exit-then-host thread and
 * reply immediately — no detached helper needed. /bg NEVER aborts a
 * running operation: if the agent is mid-turn, pi prints a notice, waits
 * for the agent to fully settle (automatic retries, auto-compaction
 * retries and queued follow-ups included) and only then shuts down
 * gracefully, flushing the session; the daemon's wait thread has no
 * timeout, so it hosts the session as `pi --session <file>` whenever the
 * process goes away. Reattach later with `pi-rc attach`. Ephemeral
 * sessions (--no-session) cannot be handed over.
 *
 * The extension also announces the session file to the daemon on every
 * session start (and again if it changes): the daemon stores it per
 * hosted session so that an abnormally dying pi (crash, SIGKILL, OOM)
 * can be revived headless from the same conversation. The announce
 * reply also names any OTHER live hosted session backing the same
 * conversation — possible when pi's resume picker opens a live session
 * from a second terminal. With takeover (always requested) the daemon
 * resolves the duplicate: a BUSY holder wins — the daemon hands this
 * duplicate's bridge viewers to it and this pi shuts down, so resuming
 * a working conversation lands on the live view; holders that are
 * merely idle at the prompt instead get absorbed — this pi keeps the
 * conversation and stays open, so an in-TUI /resume never tears down
 * the view the user is in. Without a handoff or absorption (older
 * daemon, vanished holder) the extension falls back to a warning
 * naming the holder and its attach command, since pi has no
 * cross-process session locking.
 *
 * /new and /resume are carried, never terminated: pi's in-process
 * switch tears the current session down (session.abort() on an
 * in-flight turn). In a hosted session the extension cancels the
 * switch via session_before_switch and asks the daemon to carry
 * instead: /new moves this terminal's bridge onto a fresh hosted
 * session; /resume moves it onto a live holder of the picked
 * conversation or a fresh session resuming the file. Either way this
 * pi keeps running headless with its conversation — detach and attach
 * to the new view, old session backgrounded, in-flight work untouched.
 *
 * Run-state publishing keeps other terminals in sync: before each agent
 * turn the extension reports "busy" to the daemon and when the agent
 * loop settles it reports "idle", so `pi-rc ls` and every attach notice
 * can show whether the model is working without attaching. Both are
 * fire-and-forget; a missing or unreachable daemon only costs the
 * crash-revive safety net and the state display.
 *
 * /daemon-purge is the operator's manual force purge: it stops every
 * hosted session that is detached and model-idle immediately, whatever
 * its age. The automatic GC reaper only asks such sessions to reap
 * themselves through the `daemon_gc_reap` tool, after the reaper window
 * (`piDaemon.sessionReapIdleHours`); this command is the explicit forceful
 * counterpart, and it spares attached and busy sessions. Separately,
 * an automatic session-store sweep discards aged conversations no live
 * session backs.
 *
 * Ctrl+D cannot be used for this: pi refuses extension shortcuts that
 * conflict with a built-in binding (app.exit is Ctrl+D) — registration is
 * skipped with a startup diagnostic. /bg is the supported backgrounding
 * action; stock Ctrl+D behavior is untouched everywhere.
 */

import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	watch,
} from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import type {
	ExecOptions,
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { CommsCli } from "./comms/client.ts";
import { CommsAcknowledgements } from "./comms/acknowledgements.ts";
import { CommsDelivery } from "./comms/delivery.ts";
import {
	CommsSessionTools,
} from "./comms/session-tools.ts";
import { CommsMessageLog } from "./comms/message-log.ts";
import { CommsTools } from "./comms/tools.ts";
import { CommsPolicy } from "./settings/comms-policy.ts";
import { DaemonSettingsPresenter } from "./settings/presenter.ts";
import { RunStatePublisher } from "./session-state/publisher.ts";
import { resolveEndpointPath } from "./services/discovery.ts";

/** pi-rc: always the installed launcher, which selects the active
 *  generation from the installer's manifest. A clone's own copy would
 *  follow the checkout rather than the installed release and skip the
 *  installed defaults. */
export function resolvePiRc(): string {
	return join(process.env.HOME || homedir(), ".local", "bin", "pi-rc");
}

/** The daemon entry: the installed launcher for the same reason. */
function resolveDaemon(): string {
	return join(process.env.HOME || homedir(), ".local", "bin", "pi-daemon");
}

/** The control endpoint file: explicit override, the live session-host
 *  descriptor, then the legacy RuntimeLayout path. `platform` is
 *  injectable so the Windows branches are testable. */
export function endpointPath(platform: string = process.platform): string {
	return resolveEndpointPath(undefined, platform);
}

/** The daemon's state home for the log path, mirroring RuntimeLayout. */
export function stateHome(platform: string = process.platform): string {
	if (process.env.XDG_STATE_HOME) return process.env.XDG_STATE_HOME;
	if (platform === "win32") {
		return process.env.LOCALAPPDATA || homedir();
	}
	return join(process.env.HOME || homedir(), ".local", "state");
}

/** The daemon's state root as this session's daemon publishes it. The
 *  service passes PI_DAEMON_STATE_DIR to every child it starts, so a
 *  hosted session reads the root of the daemon hosting it rather than
 *  assuming where that daemon keeps its state; the legacy path is the
 *  fallback for the daemon that never set the variable. */
export function daemonStateDir(
	platform: string = process.platform,
): string {
	return process.env.PI_DAEMON_STATE_DIR
		|| join(stateHome(platform), "pi-pty-host");
}

/** The directory the daemon leaves this session's reload requests in,
 *  mirroring the service's SessionReload (state root/extensions-reload/
 *  <name>/<round>.json: each round writes its own file, so a delayed
 *  consumer can never take a later round's request). Empty outside
 *  hosting: only hosted sessions are ever signaled. */
export function reloadSignalDir(
	session: string = process.env.PI_HOSTED_SESSION || "",
	platform: string = process.platform,
): string {
	if (!session) return "";
	return join(daemonStateDir(platform), "extensions-reload", session);
}

/** The daemon's per-session GC reap-request file. Empty outside hosting:
 *  only hosted sessions are ever asked. The daemon writes it under the
 *  state root it passes to every child (PI_DAEMON_STATE_DIR), not under
 *  the legacy agent-wide state home, so an older extension watching the
 *  retired location can never answer a new request. */
export function gcReapRequestPath(
	session: string = process.env.PI_HOSTED_SESSION || "",
	platform: string = process.platform,
): string {
	if (!session) return "";
	return join(daemonStateDir(platform), "reap-offers", `${session}.json`);
}

/** Resolve a Python interpreter without a platform branch. */
function resolvePython(): string {
	if (process.env.PYTHON) return process.env.PYTHON;
	for (const candidate of ["python3", "python", "py"]) {
		try {
			const probe = spawnSync(candidate, ["--version"], {
				stdio: "ignore",
				windowsHide: true,
			});
			if (probe.status === 0) return candidate;
		} catch {
			// try the next candidate
		}
	}
	return "python3";
}

/** The GUI-subsystem twin candidates for a Python interpreter, in
 *  preference order. Mirrors pi-teams' WindowlessPython mapping so a
 *  detached daemon never flashes a console window on Windows. */
export function windowlessCandidates(interpreter: string): string[] {
	const lower = interpreter.toLowerCase();
	const candidates: string[] = [];
	if (lower.endsWith("python.exe")) {
		candidates.push(
			interpreter.slice(0, -"python.exe".length) + "pythonw.exe");
	} else if (lower.endsWith("python3.exe")) {
		candidates.push(
			interpreter.slice(0, -"python3.exe".length) + "pythonw.exe");
	}
	if (lower === "python" || lower === "python.exe") {
		candidates.push("pythonw");
	}
	if (lower === "py" || lower === "py.exe") candidates.push("pyw");
	candidates.push("pythonw");
	return candidates;
}

/** The windowless Python to launch the detached daemon with: the
 *  GUI-subsystem twin of the resolved interpreter first, then the
 *  windowless names, then the interpreter itself as a last resort. */
function resolveWindowlessPython(): string {
	if (process.platform !== "win32") return resolvePython();
	const base = resolvePython();
	for (const candidate of windowlessCandidates(base)) {
		if (candidate === base) continue;
		try {
			const probe = spawnSync(candidate, ["-c", "pass"], {
				stdio: "ignore",
				windowsHide: true,
			});
			if (probe.status === 0) return candidate;
		} catch {
			// try the next candidate
		}
	}
	return base;
}

/** Launches a bundled Python console script through the OS launcher:
 *  POSIX execs the shebang'd file directly, while Windows has no shebang
 *  and must exec the (windowless) interpreter with the file as its first
 *  argument. One seam so every extension launches scripts identically. */
export class ProcessRunner {
	constructor(
		private readonly exec: (
			file: string,
			args: string[],
			options?: ExecOptions,
		) => Promise<any>,
		private readonly platform: string = process.platform,
		private readonly interpreter: () => string = resolveWindowlessPython,
	) {}

	/** Run `file` with `args` under this platform's launcher. */
	run(file: string, args: string[], options?: ExecOptions): Promise<any> {
		if (this.platform === "win32") {
			return this.exec(this.interpreter(), [file, ...args], options);
		}
		return this.exec(file, args, options);
	}
}

/** One line of the daemon's announce reply, parsed. */
interface Handoff {
	name: string;
	state: string;
}

/** Holds a control connection open until this pi exits: the daemon hosts
 *  the handed-over session when the connection reaches EOF, so liveness
 *  is connection-based and never a pid probe. */
export class HandoverHold {
	private readonly path: string | undefined;
	private socket: ReturnType<typeof createConnection> | null = null;

	constructor(path?: string) {
		this.path = path;
	}

	/** Send the hold handover and resolve true once the daemon has
	 *  registered it. The connection stays open; its later close (this
	 *  process exiting) is the daemon's host signal. */
	async open(file: string, dir: string): Promise<boolean> {
		let endpoint: { host?: string; port?: number; token?: string };
		try {
			endpoint = JSON.parse(
				readFileSync(this.path ?? endpointPath(), "utf8"));
		} catch {
			return false;
		}
		if (!endpoint.host || !endpoint.port) return false;
		return await new Promise<boolean>((resolve) => {
			const sock = createConnection({
				host: endpoint.host,
				port: endpoint.port,
			});
			this.socket = sock;
			let buffer = "";
			let phase = "hello";
			let settled = false;
			const finish = (value: boolean): void => {
				if (settled) return;
				settled = true;
				if (!value) {
					this.socket = null;
					try {
						sock.destroy();
					} catch {
						// already gone
					}
				}
				resolve(value);
			};
			sock.setNoDelay(true);
			sock.on("connect", () => {
				sock.write(JSON.stringify({ cmd: "hello",
					token: endpoint.token }) + "\n");
			});
			sock.on("data", (chunk: Buffer) => {
				buffer += String(chunk);
				while (buffer.includes("\n")) {
					const index = buffer.indexOf("\n");
					const line = buffer.slice(0, index);
					buffer = buffer.slice(index + 1);
					if (!line.trim()) continue;
					let msg: { ok?: boolean };
					try {
						msg = JSON.parse(line);
					} catch {
						finish(false);
						return;
					}
					if (phase === "hello") {
						if (!msg.ok) {
							finish(false);
							return;
						}
						phase = "handover";
						sock.write(JSON.stringify({ cmd: "handover",
							file, dir, hold: true }) + "\n");
						continue;
					}
					finish(Boolean(msg.ok));
					return;
				}
			});
			sock.on("error", () => finish(false));
		});
	}
}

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
		daemonPath: string = resolveDaemon(),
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
		const child = spawn(resolveWindowlessPython(),
			[this.daemonPath], {
				detached: true,
				windowsHide: true,
				stdio: ["ignore", log, log],
			});
		child.unref();
		return child;
	}

	private async ensureDetached(): Promise<boolean> {
		if (existsSync(endpointPath())) return false;
		if (this.starting) return false;
		this.starting = true;
		try {
			const logDir = join(stateHome(), "pi-pty-host");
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

/** A token-stamped reload request the daemon left for this session. */
interface ReloadSignal {
	token?: unknown;
	run?: unknown;
	generation?: unknown;
}

/** Watches the daemon's reload requests for this run and turns one into
 *  pi's own programmatic reload, without the daemon typing "/reload".
 *
 *  The daemon writes <state>/extensions-reload/<session>/<round>.json
 *  carrying that round's token, the run it is for (id and generation),
 *  and then waits briefly for the file to disappear. This class watches
 *  the directory and, for a request that names its own run, queues
 *  `/daemon-reload --signal <round>`; the handler then removes exactly
 *  that file and only then runs pi's own reload. Whichever side removes
 *  the file first owns the action - the daemon's claim is what lets it
 *  fall back to typing /reload - and a round's pathname is unique, so
 *  neither side can delete or answer another round's request. A request
 *  naming another run is left alone: a successor that took the session
 *  name must never answer its predecessor's reload. Consumed rounds
 *  never fire again, and the watcher is session-scoped: it is stopped on
 *  every session_shutdown and re-armed by the next session_start, which
 *  re-scans the directory so a round a reload left on disk is answered. */
export class HostedReloadWatcher {
	private watcher: ReturnType<typeof watch> | null = null;
	/** Token observed but not yet consumed by the reload command. */
	pendingToken: string | null = null;
	/** Last token actually consumed; a repeat can never fire twice. */
	private lastConsumed: string | null = null;

	constructor(
		private readonly signalDir: string,
		private readonly queueReload: (token: string) => void,
		private readonly run: string = process.env.PI_DAEMON_RUN_ID || "",
		private readonly generation: string =
			process.env.PI_DAEMON_RUN_GENERATION || "",
	) {}

	/** Watch the signal directory; a request written before this point
	 *  (between daemon write and watcher registration) is picked up by
	 *  the scan. No-op outside hosting (empty signal path). */
	start(): void {
		if (!this.signalDir) return;
		this.stop();
		try {
			mkdirSync(this.signalDir, { recursive: true });
			// Watch first, then scan: a request written between the two
			// is either already on disk for the scan or arrives as an
			// event, so neither order can lose it between them.
			this.watcher = watch(this.signalDir, () => this.peek());
			this.peek();
		} catch {
			this.watcher = null;
		}
	}

	/** Stop watching (session_shutdown): never leaves a leaked watcher
	 *  behind when the runtime is torn down for quit, reload, or a
	 *  session switch. */
	stop(): void {
		if (this.watcher === null) return;
		try {
			this.watcher.close();
		} catch {
			// Already gone.
		}
		this.watcher = null;
		this.pendingToken = null;
	}

	get watching(): boolean {
		return this.watcher !== null;
	}

	/** Read the requests and, for the first one for this run, record its
	 *  token and queue the command carrying it. The file stays on disk:
	 *  the removal is the daemon's consumption ack, so a command that
	 *  never runs degrades to the daemon's PTY-typing fallback instead of
	 *  a silently lost reload. */
	private peek(): void {
		for (const token of this.pendingTokens()) {
			this.pendingToken = token;
			this.queueReload(token);
			return;
		}
	}

	/** Every request for this run the session has not answered yet. */
	private pendingTokens(): string[] {
		let entries: string[];
		try {
			entries = readdirSync(this.signalDir);
		} catch {
			return []; // gone or unreadable: nothing pending
		}
		const tokens: string[] = [];
		for (const entry of entries) {
			if (!entry.endsWith(".json")) continue;
			const token = entry.slice(0, -".json".length);
			if (token === this.lastConsumed || token === this.pendingToken) {
				continue;
			}
			if (this.mine(this.readRequest(token))) tokens.push(token);
		}
		return tokens;
	}

	/** A request belongs to this run only when it names it: an unhosted
	 *  runtime has no identity and answers nothing. */
	private mine(request: ReloadSignal | null): boolean {
		if (request === null || !this.run || !this.generation) return false;
		return request.run === this.run
			&& request.generation === this.generation;
	}

	/** Consume the pending request: true only when this call removed the
	 *  file for exactly that token. The daemon may have claimed it first
	 *  (its fallback typed /reload instead), which answers false and
	 *  leaves the command inert. A removal that fails for any other
	 *  reason is not an acknowledgement: the file stays and the round is
	 *  not marked consumed, so a later peek may still answer it. */
	consume(token: string): boolean {
		if (token !== this.pendingToken) return false;
		this.pendingToken = null;
		try {
			rmSync(this.requestPath(token));
		} catch (err) {
			if ((err as { code?: string }).code === "ENOENT") {
				// The daemon claimed it first: it owns the action.
				this.lastConsumed = token;
			}
			return false;
		}
		this.lastConsumed = token;
		return true;
	}

	private requestPath(token: string): string {
		return join(this.signalDir, `${token}.json`);
	}

	private readRequest(token: string): ReloadSignal | null {
		try {
			return JSON.parse(
				readFileSync(this.requestPath(token), "utf8")) as ReloadSignal;
		} catch {
			return null;
		}
	}
}

/** A GC reap request the daemon left for this session. */
interface GcReapRequest {
	id?: unknown;
	ts?: unknown;
	requestId?: unknown;
	run?: unknown;
	generation?: unknown;
}

/** Watches the daemon's per-session GC reap-request file and steers the
 *  agent to reap itself.
 *
 *  When a hosted session has been detached and model-idle past its reap
 *  window, the daemon writes <state>/reap-offers/<session>.json naming the run,
 *  its generation and the offer. This class watches the directory: on a
 *  request for its own run it steers one message telling the agent to call
 *  the daemon_gc_reap tool. Each offer fires once (per requestId): a watcher
 *  restart never re-asks a surfaced offer, a request for another run is
 *  ignored, and the tool only shuts the session down after the daemon
 *  positively answered. The watcher is session-scoped: stopped on
 *  session_shutdown and session switches, re-armed by the next session_start. */
export class GcReapWatcher {
	private watcher: ReturnType<typeof watch> | null = null;
	/** requestId of the offer already surfaced to the agent. */
	private surfaced: string | null = null;

	constructor(
		private readonly requestFile: string,
		private readonly request: (name: string, path: string,
			requestId: string) => void,
		private readonly run: string = process.env.PI_DAEMON_RUN_ID || "",
		private readonly generation: string =
			process.env.PI_DAEMON_RUN_GENERATION || "",
	) {}

	/** Watch the request directory; a file written before this point
	 *  (between daemon write and watcher registration) is picked up by
	 *  the initial peek. No-op outside hosting (empty request path). */
	start(): void {
		if (!this.requestFile) return;
		this.stop();
		try {
			mkdirSync(dirname(this.requestFile), { recursive: true });
			this.watcher = watch(dirname(this.requestFile),
				(_event, filename) => {
					// filename can be null on some platforms: peek is
					// cheap and harmless, it reads only our own file.
					if (!filename || filename === basename(this.requestFile)) {
						this.peek();
					}
				});
			// Peek only after the watch is armed: the daemon writes each
			// request exactly once, so a write landing between an earlier
			// peek and the watch would be lost forever.
			this.peek();
		} catch {
			// Missing or unwatchable directory: the request is simply
			// never surfaced and the session stays (the daemon never
			// force-kills); we just never ask.
			this.watcher = null;
		}
	}

	/** Stop watching (session_shutdown / session switch): never leaves
	 *  a leaked watcher behind when the runtime is torn down. */
	stop(): void {
		if (this.watcher === null) return;
		try {
			this.watcher.close();
		} catch {
			// Already gone.
		}
		this.watcher = null;
	}

	get watching(): boolean {
		return this.watcher !== null;
	}

	/** Read the request file and surface a fresh offer exactly once. */
	private peek(): void {
		let record: GcReapRequest;
		try {
			record = JSON.parse(
				readFileSync(this.requestFile, "utf8")) as GcReapRequest;
		} catch {
			return; // gone or unreadable: nothing pending
		}
		const id = record.id, requestId = record.requestId;
		if (typeof id !== "string" || typeof requestId !== "string"
			|| !requestId) return;
		// A request belongs to this run only when it names it: an unhosted
		// runtime has no identity, and a successor must not answer its
		// predecessor's offer.
		if (!this.run || !this.generation) return;
		if (record.run !== this.run
			|| record.generation !== this.generation) return;
		if (requestId === this.surfaced) return;
		this.surfaced = requestId;
		this.request(id, this.requestFile, requestId);
	}
}

/** True when the run that just settled was interrupted: pi records a
 *  user abort as `stopReason: "aborted"` on the assistant message it was
 *  producing, and `agent_settled` itself carries no payload. Only an
 *  unreadable branch reads as a clean finish - the record then says
 *  settled, which is the conservative claim: it never invents an abort. */
export function settledAborted(ctx?: any): boolean {
	try {
		const manager = ctx?.sessionManager;
		const entries: any[] = manager?.getBranch?.()
			?? manager?.getEntries?.() ?? [];
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i];
			if (entry?.type !== "message") continue;
			const message = entry.message;
			if (message?.role !== "assistant") continue;
			return message.stopReason === "aborted";
		}
	} catch {
		// A branch this extension cannot read is not evidence of an abort.
	}
	return false;
}

export class RcBackground {
	/** Session file already reported to the daemon; skipped announces
	 *  keep the per-prompt hook free of execs. */
	private announced: string | null = null;

	private readonly piRc: string;
	private readonly hold: HandoverHold;
	private readonly supervisor: DaemonSupervisor;
	private readonly platform: string;

	/** Owns the OS launcher for pi-rc, built from the injected exec. */
	private readonly runner: ProcessRunner;

	constructor(
		exec: (file: string, args: string[], options?: ExecOptions) => Promise<any>,
		hold: HandoverHold = new HandoverHold(),
		supervisor: DaemonSupervisor | null = null,
		platform: string = process.platform,
	) {
		// One launcher for the whole app: the injected platform picks the
		// OS launch shape (the Python interpreter prefix on Windows, a
		// direct exec elsewhere), so the app's own pi-rc calls and the
		// supervisor's systemd probes follow the same injected reality.
		this.runner = new ProcessRunner(exec, platform);
		this.hold = hold;
		// Default supervisor shares this app's exec and platform so its
		// systemd probes and detached spawn follow the injected reality.
		this.supervisor = supervisor
			?? new DaemonSupervisor(resolveDaemon(), platform, this.runner);
		this.platform = platform;
		this.piRc = resolvePiRc();
	}

	/** Run pi-rc through the shared OS launcher. */
	private runPiRc(args: string[]): Promise<any> {
		return this.runner.run(this.piRc, args);
	}

	/** PI_HOSTED_SESSION is the full daemon name ("pi-<base>"); pi-rc's
	 *  session_name() prepends another "pi-", so commands taking a name
	 *  get the short form exactly like detach does. */
	private hostedSession(): string {
		return (process.env.PI_HOSTED_SESSION || "").replace(/^pi-/, "");
	}

	/** Answer one GC reap offer for this hosted session. True only when the
	 *  daemon consumed this exact offer and echoed it; a refusal, a missing
	 *  echo or a failed round-trip hands the claim back and leaves the
	 *  session running, so the caller must not shut down on false. */
	async acknowledgeGcReap(requestId: string): Promise<boolean> {
		const session = this.hostedSession();
		if (!session || !requestId) return false;
		try {
			const result = await this.runPiRc(
				["gc-reap-ack", session, requestId]);
			if (result.code === 0) return true;
		} catch {
			// An answer that never reached the daemon is no answer at all:
			// the claim is handed back below instead of fencing the run.
		}
		try {
			await this.runPiRc(
				["gc-reap-ack", session, requestId, "--release"]);
		} catch {
			// The run stays fenced only until its child exits.
		}
		return false;
	}

	/** Ensure the daemon is reachable, starting the background service
	 *  when it is not present: the user unit where a service manager
	 *  owns the daemon (the fresh daemon's roster converge shuts any
	 *  stray detached successor down), the detached windowless daemon
	 *  where none does. Best-effort; returns whether it started
	 *  something so the caller can tell the user. */
	async ensureDaemon(): Promise<boolean> {
		return this.supervisor.ensure();
	}

	/** The operator's manual force purge: stop every hosted session that
	 *  is detached and model-idle, whatever its age, and keep its
	 *  conversation. This is the explicit counterpart to the automatic
	 *  voluntary reap request, and returns the stopped session names from
	 *  pi-rc's tab-delimited report. Attached and busy sessions are never
	 *  purged. */
	async purgeIdleSessions(): Promise<string[]> {
		const result = await this.runPiRc(["daemon-purge"]);
		if (result.code !== 0) {
			throw new Error((result.stderr || result.stdout || "").trim()
				|| `pi-rc daemon-purge exit ${result.code}`);
		}
		return (result.stdout || "")
			.split("\n")
			.filter((line: string) => line.startsWith("purged\t"))
			.map((line: string) => line.slice("purged\t".length).trim())
			.filter(Boolean);
	}

	/** Whether a service manager owns the daemon (see
	 *  DaemonSupervisor.hasServiceUnit — the probe's single owner). */
	async hasServiceUnit(): Promise<boolean> {
		return this.supervisor.hasServiceUnit();
	}

	/** Whether this host can restart the daemon for the caller: Windows
	 *  restarts it through the supervisor, and a POSIX host only where
	 *  the unit exists. */
	async managesDaemon(): Promise<boolean> {
		return this.platform === "win32" || await this.hasServiceUnit();
	}

	/** Restart the background service directly. Wherever a service
	 *  manager owns the daemon (POSIX with the unit installed) the
	 *  fresh daemon is born supervised, so the unit is what restarts
	 *  it; Windows has no service manager, so the daemon is stopped
	 *  and the supervisor respawns it windowless. The persisted
	 *  registry survives, so a later attach resumes a hosted session's
	 *  conversation; nothing respawns by itself. Throws on failure so
	 *  the caller can report and keep the session alive. */
	async restartService(): Promise<void> {
		if (this.platform === "win32") {
			const stop = await this.runPiRc(["daemon-stop"]);
			if (stop.code !== 0 && !stop.killed) {
				throw new Error((stop.stderr || "").trim()
					|| `pi-rc daemon-stop exit ${stop.code}`);
			}
			await this.supervisor.ensure();
			// The windowless spawn publishes the endpoint asynchronously;
			// give it a bounded window to come up.
			const deadline = Date.now() + 5000;
			while (!existsSync(endpointPath()) && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 100));
			}
			if (!existsSync(endpointPath())) {
				throw new Error("daemon did not come back up");
			}
			return;
		}
		const result = await this.runner.run("systemctl",
			["--user", "restart", "pi-daemon.service"]);
		if (result.code !== 0) {
			throw new Error((result.stderr || result.stdout || "").trim()
				|| `systemctl exit ${result.code}`);
		}
	}

	/** Tell the daemon which session file backs this hosted pi so an
	 *  abnormal death can be revived as `pi --session <file>`. The daemon
	 *  also rewrites its registry argv with it, so a later attach resumes
	 *  the same conversation instead of a blank one, and replies
	 *  with any other live holder of the same conversation plus, with
	 *  takeover, its resolution of the duplicate. No-op outside hosting
	 *  and for ephemeral sessions; failures are retried on the next
	 *  prompt (the announced marker is only set on success). */
	async announce(ctx: any): Promise<void> {
		const session = this.hostedSession();
		if (!session) return;
		const file: string | null | undefined =
			ctx?.sessionManager?.getSessionFile?.();
		if (!file || file === this.announced) return;
		try {
			const result = await this.runPiRc(
				["announce", session, file, "--takeover"]);
			if (result.code !== 0) return;
			this.announced = file;
			const lines: string[] = (result.stdout || "")
				.split("\n")
				.map((l: string) => l.trim());
			const handoff: Handoff | undefined = lines
				.map((l) => /^handoff (.+)\t(\S+)$/.exec(l))
				.filter(Boolean)
				.map((m) => ({ name: m![1], state: m![2] }))[0];
			const tookOver: string[] = lines
				.filter((l) => l.startsWith("took-over\t"))
				.map((l) => l.slice("took-over\t".length))
				.filter(Boolean);
			if (tookOver.length > 0) {
				// Idle holders of the picked conversation were absorbed:
				// this session keeps the conversation and stays open — no
				// shutdown, the user never leaves their view.
				ctx?.ui?.notify?.(
					`Took this conversation over from idle session${tookOver.length > 1 ? "s" : ""} ` +
						`${tookOver.join(", ")}; their views follow here.`,
					"info",
				);
				return;
			}
			if (handoff) {
				if (typeof ctx?.shutdown === "function") {
					ctx?.ui?.notify?.(
						`This conversation is already live in ${handoff.name} ` +
							`(${handoff.state === "busy" ? "model working" : "idle"}); ` +
							`handing this view over to it.`,
						"info",
					);
					ctx.shutdown();
				} else {
					// Without a way to shut this duplicate down it would
					// linger headless beside the holder; point the user at
					// the live view instead.
					ctx?.ui?.notify?.(
						`This conversation is already live in ${handoff.name} ` +
							`(${handoff.state === "busy" ? "model working" : "idle"}); ` +
							`attach there: pi-rc attach ${handoff.name}`,
						"warning",
					);
				}
				return;
			}
			// Multi-terminal sync without a handoff (daemon too old to take
			// over, or the holder vanished): another live hosted session
			// backing this conversation means pi's picker duplicated a live
			// session; the copies would diverge silently (pi has no
			// cross-process session locking).
			const others: string[] = lines
				.filter((l) => l.startsWith("also-live "))
				.map((l) => l.split(/\s+/)[1])
				.filter(Boolean);
			if (others.length > 0) {
				ctx?.ui?.notify?.(
					`This conversation is also live in hosted session${others.length > 1 ? "s" : ""} ${others.join(", ")}; ` +
						`those copies do not share state with this one. Attach the live one instead: pi-rc attach ${others[0]}`,
					"warning",
				);
			}
		} catch {
			// The daemon stores nothing: crash revival is simply unavailable.
		}
	}

	/** The runtime is going away: no further publish describes this
	 *  session (see the publisher module). Only a quit ends the process;
	 *  a reload or a session switch keeps it, and its publishes must land. */
	stopPublishing(reason?: string): void {
		RunStatePublisher.shared.stop(reason);
	}

	/** Publish whether the model is working so other terminals can see
	 *  the state in `pi-rc ls` and attach notices without attaching.
	 *  Skipped without a session file: hosted `--no-session` children
	 *  (one-shots) inherit this session's name in their env,
	 *  and their start/end would otherwise overwrite the working
	 *  session's daemon-side state. Fire-and-forget: cosmetic only when
	 *  the daemon is unreachable.
	 *
	 *  The daemon keeps these publishes as a durable run-outcome record,
	 *  so two rules matter here: nothing is published after a quit, which
	 *  pi always emits before it disposes the runtime — a turn killed
	 *  mid-flight must stay `busy` and read as a death, not as a settle,
	 *  while a reload in the same process goes on publishing — and
	 *  `aborted` rides along with the idle publish so an interrupted turn
	 *  is never mistaken for a finished one. `seq` orders this publisher
	 *  against the offload one. */
	async setState(state: "busy" | "idle" | "waiting", aborted = false,
		ctx?: any): Promise<void> {
		const session = this.hostedSession();
		if (!session) return;
		if (ctx && !ctx?.sessionManager?.getSessionFile?.()) return;
		await RunStatePublisher.shared.publish((args) => this.runPiRc(args),
												session, state, aborted);
	}

	/** The daemon closes every attached client bridge for this session;
	 *  the session and its pi process stay alive hosted (milliseconds
	 *  round-trip). With several terminals sharing the view, /bg drops
	 *  all of them — the daemon cannot tell which one asked. The user
	 *  reattaches with: pi-rc attach <name>. */
	async detach(ctx: any): Promise<void> {
		const session = this.hostedSession();
		if (!session) return;
		const result = await this.runPiRc( ["detach", session]);
		if (result.code !== 0 && !result.killed) {
			ctx?.ui?.notify?.(
				`Detach failed: ${(result.stderr || result.stdout || "").trim() || `exit ${result.code}`}`,
				"warning",
			);
			return;
		}
	}

	/** Take the running pi out of the foreground WITHOUT ever touching the
	 *  model: /bg must never stop or abort an in-flight operation. If the
	 *  agent is busy, ctx.waitForIdle() resolves only when the whole agent
	 *  loop has settled (automatic retries, auto-compaction retries and
	 *  queued follow-ups included — the settle signal pi's agent_settled
	 *  event also reports); pi then exits cleanly through ctx.shutdown(),
	 *  which flushes the session before the process goes away. The
	 *  daemon's wait-for-exit thread (pi-daemon handover_thread) polls the
	 *  pid with no timeout, so a long settle simply delays the adoption.
	 *  If the settle wait itself fails, pi stays up untouched: the daemon
	 *  keeps waiting and adoption still happens whenever this pi later
	 *  exits for any reason. */
	async exitAfterSettle(ctx: any): Promise<void> {
		if (!ctx?.isIdle?.()) {
			ctx?.ui?.notify?.(
				"bg: waiting for the current operation to settle before backgrounding...",
				"info",
			);
			if (typeof ctx.waitForIdle === "function") {
				await ctx.waitForIdle();
			}
			// Without waitForIdle (older pi), ctx.shutdown() below still
			// defers until the agent is idle, so the wait degrades to the
			// same graceful behavior rather than an interruption.
		}
		// Graceful: flushes the session before the process goes away; the
		// daemon starts the hosted session only after this process is gone.
		ctx.shutdown();
	}

	/** Take the running pi out of the foreground WITHOUT ever touching
	 *  the model, handing its saved session to the pi-daemon. */
	async handover(ctx: any): Promise<void> {
		const sessionFile: string | null | undefined =
			ctx?.sessionManager?.getSessionFile?.();
		if (!sessionFile) {
			ctx?.ui?.notify?.(
				"Cannot background an ephemeral session (--no-session): nothing is persisted to hand over.",
				"warning",
			);
			return;
		}

		const dir = process.cwd();

		// Preflight: the daemon hosts one session per target name, so ask it
		// for the verdict for this exact session file: "target:<name>" means
		// host under that name (a distinct name when the directory's primary
		// is taken by another conversation); "hosted:<name>" (with exit 3)
		// means this session is already hosted — attach instead of
		// duplicating it. Exit 4 means the daemon is unreachable.
		const check = await this.runPiRc(
			["handover", sessionFile, dir, "--check"]);
		const verdict = (check.stdout || "").trim();
		const match = /^(target|hosted):(.+)$/.exec(verdict);
		if (match && match[1] === "hosted") {
			ctx?.ui?.notify?.(
				`This session is already hosted (${match[2]}); attach with: pi-rc attach ${match[2].replace(/^pi-/, "")}`,
				"warning",
			);
			return;
		}
		if (check.code !== 0 || !match) {
			ctx?.ui?.notify?.(
				`Handover unavailable: ${(check.stderr || check.stdout || "").trim() || `exit ${check.code}`}`,
				"warning",
			);
			return;
		}
		const name = match[2];

		// Register the handover with the daemon and keep the connection
		// open: its EOF when this pi exits is the daemon's host signal
		// (connection liveness, never a pid probe). Fall back to a
		// short-lived pi-rc that holds the same connection itself when the
		// endpoint file is not reachable.
		const held = await this.hold.open(sessionFile, dir);
		if (!held) {
			void this.runPiRc( [
				"handover",
				sessionFile,
				dir,
				"--after-exit",
				String(process.pid),
			]);
		}

		ctx?.ui?.notify?.(
			`Handing this session to the pi-daemon as ${name}; pi will exit and the session lives on there. Reattach later with: pi-rc attach ${name.replace(/^pi-/, "")}`,
			"info",
		);
		// Fire-and-forget so the TUI stays responsive during the settle
		// wait; the handler returns immediately either way.
		void this.exitAfterSettle(ctx).catch((err: unknown) => {
			ctx?.ui?.notify?.(
				`bg: could not finish backgrounding (${err instanceof Error ? err.message : String(err)}); pi stays up and the daemon adopts the session whenever pi exits.`,
				"warning",
			);
		});
	}

	/** /bg: detach when hosted, hand over to the pi-daemon
	 *  otherwise. */
	async background(ctx: any): Promise<void> {
		if (process.env.PI_HOSTED) {
			await this.detach(ctx);
		} else {
			await this.handover(ctx);
		}
	}

	/** /new and /resume must never terminate or abort a hosted session:
	 *  pi's in-process switch tears the current session down
	 *  (session.abort()). In a hosted session, cancel the switch and
	 *  carry instead — /new onto a fresh hosted session, /resume onto a
	 *  live holder of the picked conversation or a fresh session
	 *  resuming the file. If the daemon cannot do it, keep the session
	 *  and say why: a hosted /resume is never allowed to abort. Outside
	 *  hosting, pi's native behavior applies untouched. */
	async beforeSwitch(event: any, ctx: any): Promise<{ cancel: boolean } | void> {
		const reason = event?.reason;
		if (reason !== "new" && reason !== "resume") return;
		const session = this.hostedSession();
		if (!session) return;
		try {
			let failure: string | undefined;
			if (reason === "resume") {
				const target = event.targetSessionFile;
				const current = ctx?.sessionManager?.getSessionFile?.();
				if (target && target !== current) {
					const result = await this.runPiRc(
						["resume", session, target]);
					if (result.code !== 0) {
						failure = (result.stderr || "").trim()
							|| `pi-rc resume exit ${result.code}`;
					}
				}
			} else {
				const result = await this.runPiRc(["carry", session]);
				if (result.code !== 0) {
					failure = (result.stderr || "").trim()
						|| `pi-rc carry exit ${result.code}`;
				}
			}
			if (failure) {
				ctx?.ui?.notify?.(
					`Could not carry this hosted session (${failure}); ` +
					"staying here instead of aborting it.", "warning");
			}
		} catch (err) {
			ctx?.ui?.notify?.(
				`Daemon unreachable for ${reason} ` +
				`(${err instanceof Error ? err.message : String(err)}); ` +
				"staying here instead of aborting this session.", "warning");
		}
		return { cancel: true };
	}
}

/** A command handler's arguments, whichever shape pi hands over. */
function commandArgs(args: unknown): string {
	if (Array.isArray(args)) return args.map((part) => String(part)).join(" ");
	return String(args ?? "").trim();
}

export default function (pi: ExtensionAPI) {
	const app = new RcBackground((file, args) => pi.exec(file, args));

	// The daemon signals a hosted session to reload by writing its
	// per-session signal file; the command below is the reload
	// entrypoint (ctx.reload() is command-context-only per pi's docs),
	// and the watcher queues it exactly once per fresh round token.
	const reloadWatcher = new HostedReloadWatcher(reloadSignalDir(), (token) => {
		try {
			// The command carries its round, so a queued copy can never
			// answer a later one. expandPromptTemplates dispatches
			// extension commands: a bare slash message would otherwise be
			// submitted as a plain user prompt instead of running it.
			pi.sendUserMessage(`/daemon-reload --signal ${token}`, {
				deliverAs: "followUp",
				expandPromptTemplates: true,
			});
		} catch {
			// Delivery unavailable: the signal file stays on disk and the
			// daemon falls back to typing /reload into the PTY.
		}
	});

	// Watch for the daemon's reload signal for the lifetime of the
	// session runtime; session_shutdown tears it down so a reload or
	// session switch never leaks a watcher.
	pi.on("session_start", async () => {
		// A quit stops publishing for the session it guarded, not for the
		// process: if pi starts another runtime here, it must be visible.
		RunStatePublisher.shared.resume();
		reloadWatcher.start();
	});
	pi.on("session_shutdown", async () => {
		reloadWatcher.stop();
	});

	// The daemon asks a detached model-idle session to reap itself by
	// writing a per-session request file; the watcher surfaces one turn
	// telling the agent to call the daemon_gc_reap tool, which answers the
	// offer and only then shuts the session down.
	let pendingReap: string | null = null;
	const gcReapWatcher = new GcReapWatcher(
		gcReapRequestPath(), (_name, path, requestId) => {
			// The turn this starts publishes its own busy state through the
			// agent_start hook, so the record never reads idle while the
			// agent answers the offer.
			pendingReap = requestId;
			// A custom message, not a user prompt: pi takes an object here,
			// and a bare string reaches the model as an empty turn.
			void pi.sendMessage({
				customType: "daemon-gc-reap",
				display: true,
				content: "pi-daemon: this session has been detached and " +
					"model-idle past its reap window. Call the `daemon_gc_reap` " +
					"tool to answer this offer, or keep working to stay alive; " +
					`the request at \`${path}\` stays until the daemon consumes ` +
					"or withdraws it.",
			}, { triggerTurn: true, deliverAs: "steer" });
		});
	pi.on("session_start", async () => {
		pendingReap = null;
		gcReapWatcher.start();
	});
	pi.on("session_shutdown", async () => {
		pendingReap = null;
		gcReapWatcher.stop();
	});

	// The one GC reaper tool: calling it answers the daemon's offer, and
	// only a positive answer ends this session. An unhosted runtime, a
	// stale offer or an unreachable daemon leaves it running.
	pi.registerTool({
		name: "daemon_gc_reap",
		label: "daemon gc reap",
		description:
			"Answer a pi-daemon reap offer for this hosted session. Call " +
			"pre_daemon for the pi-daemon catalog and conventions.",
		promptGuidelines: [
			"Call daemon_gc_reap only in answer to a pi-daemon reap " +
				"request; it ends this session.",
		],
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const requestId = pendingReap;
			if (!requestId) {
				return {
					content: [{
						type: "text",
						text: "no reap request is pending",
					}],
					details: undefined,
				};
			}
			if (!await app.acknowledgeGcReap(requestId)) {
				return {
					content: [{
						type: "text",
						text: "the daemon did not accept this reap request; " +
							"the session stays running",
					}],
					details: undefined,
				};
			}
			pendingReap = null;
			ctx.shutdown();
			return {
				content: [{ type: "text", text: "reaping this session" }],
				details: undefined,
			};
		},
	});

	// Agent comms: the documented operator CLI is the only client, so the
	// tools shell out to it and return its JSON answer unchanged. The
	// receiver holds the mailbox between waits so mail arrives while the
	// agent works; every sent and received message is visible in the
	// branch; and a delivered message must be acknowledged — and answered
	// — before any other tool runs.
	const commsPolicy = new CommsPolicy().settings();
	if (commsPolicy.enabled) {
		const commsCli = new CommsCli(
			new ProcessRunner((file, args, options) => pi.exec(file, args, options)),
		);
		const commsLog = new CommsMessageLog(pi, commsPolicy.previewChars);
		commsLog.registerRenderer(pi);
		const commsAcks = new CommsAcknowledgements(commsCli, commsLog, pi);
		const commsDelivery = new CommsDelivery(commsCli, commsLog, pi, commsAcks, {
			holdMs: commsPolicy.holdMs,
			retryInitialMs: commsPolicy.retryInitialMs,
			retryMaxMs: commsPolicy.retryMaxMs,
		});
		new CommsTools(commsCli, commsLog, {
			delivery: commsDelivery,
			acks: commsAcks,
			setWaitState: (waiting) => {
				void app.setState(waiting ? "waiting" : "busy");
			},
			waitUpdateMs: commsPolicy.waitUpdateMs,
		}).register(pi);
		new CommsSessionTools(commsCli, {
			setWaitState: (waiting) => {
				void app.setState(waiting ? "waiting" : "busy");
			},
			waitUpdateMs: commsPolicy.waitUpdateMs,
		}).register(pi);
		commsAcks.register(pi);
		// The ledger, the traffic log, and the receiver all rebuild from the
		// active branch, so every transition that changes it re-attaches them
		// together and a turn may not carry one branch's state into another.
		const attachComms = (ctx: ExtensionContext) => {
			commsLog.attach(ctx);
			commsAcks.attach(ctx);
			commsDelivery.attach(ctx);
		};
		pi.on("session_start", async (_event, ctx) => {
			attachComms(ctx);
			// The launch environment may name the mailbox only after the
			// first agent start resolved it; start is idempotent.
			commsDelivery.start();
		});
		pi.on("session_tree", async (_event, ctx) => {
			// A hold belongs to the branch it started on: its answer would
			// advance the cursor of the branch just landed on, skipping mail
			// that branch has not seen. Abort it and let the loop leave before
			// the landed branch's records are restored.
			await commsDelivery.stop();
			attachComms(ctx);
			commsDelivery.start();
		});
		pi.on("agent_start", async () => {
			commsDelivery.start();
		});
		pi.on("session_shutdown", async () => {
			await commsDelivery.stop();
		});

		// The operator's escape from the acknowledgement gate: a slash command
		// is not a tool call, so it runs while the gate blocks every tool. It
		// claims no service acknowledgement for the ids it releases.
		pi.registerCommand("comms-release", {
			description:
				"Release every outstanding agent-comms acknowledgement this " +
				"session owes, opening the acknowledgement gate",
			handler: async (args, ctx) => {
				if (commandArgs(args).trim()) {
					ctx.ui?.notify?.("Usage: /comms-release", "warning");
					return;
				}
				const report = commsAcks.release();
				if (!report.released.length) {
					ctx.ui?.notify?.(
						report.unreadable
							? "The agent-comms branch could not be read. The gate " +
								"was cleared, but its obligations could not be " +
								"enumerated or durably released; they may return " +
								"when the branch is readable."
							: "No agent-comms acknowledgements are owed.",
						report.unreadable ? "warning" : "info");
					return;
				}
				const lines = report.released.map((item) =>
					`${item.messageId}: reply ` +
					`${item.replySent ? "recorded" : "not recorded"}; ` +
					"service acknowledgement not recorded locally; release " +
					(item.durable ? "durable" : "NOT durable"));
				const durable = report.released.every((item) => item.durable);
				ctx.ui?.notify?.(
					`Released agent-comms obligations:\n${lines.join("\n")}` +
						(durable ? "" : "\nA release the branch refused opens " +
							"this session now but can re-arm after a reload."),
					durable ? "info" : "warning");
			},
		});
	}

	// Reload entrypoint queued by the signal watcher. With a fresh
	// pending signal this is terminal per pi's ctx.reload() contract:
	// consume the signal (so the daemon counts the round as consumed),
	// then run the same flow as /reload and stop. Manual invocation
	// (no pending signal) restarts the daemon instead: an in-place
	// reload would be inert, while a restart adopts a newly installed
	// pi-daemon build.
	pi.registerCommand("daemon-reload", {
		description:
			"Reload resources on the daemon's signal; without a pending signal, restart the pi-daemon to adopt a newly installed build (the systemd user unit where it exists, a stop and start on Windows, and by hand elsewhere)",
		handler: async (args, ctx) => {
			// " --signal <round>" is the watcher's own invocation, and it is
			// terminal whatever consumption answers: once the daemon has
			// taken the request back it typed the command itself, so this
			// queued copy must never fall through to the restart below.
			const signal = /^--signal\s+(\S+)$/.exec(commandArgs(args));
			if (signal) {
				if (reloadWatcher.consume(signal[1])) await ctx.reload();
				return;
			}
			// Manual invocation: restart the daemon along the path the
			// host actually manages, so a newly installed build is adopted.
			// A service manager that owns the daemon (POSIX with the
			// unit installed) is what restarts it, and Windows restarts it
			// through the supervisor, which respawns the stopped daemon. A
			// POSIX host without the unit has no such path: no installed
			// supervisor re-adopts a detached successor, so the operator
			// stops and starts the daemon itself. No path respawns a
			// session: the kept registry is what a later attach resumes
			// from, so this window's viewers must reattach.
			const managed = await app.managesDaemon().catch(() => false);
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
				await app.restartService();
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
