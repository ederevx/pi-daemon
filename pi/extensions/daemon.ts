/**
 * pi-daemon extension entry point, split into the owners under daemon/.
 * The composition and event order move here as each owner lands.
 */

import { mkdirSync, readdirSync, readFileSync, rmSync, watch } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { CommsCli } from "./comms/client.ts";
import { CommsAcknowledgements } from "./comms/acknowledgements.ts";
import { CommsDelivery } from "./comms/delivery.ts";
import { CommsSessionTools } from "./comms/session-tools.ts";
import { CommsMessageLog } from "./comms/message-log.ts";
import { CommsTools } from "./comms/tools.ts";
import { CommsPolicy } from "./settings/comms-policy.ts";
import { DaemonSettingsPresenter } from "./settings/presenter.ts";
import { RunStatePublisher } from "./session-state/publisher.ts";
import { RcBackground } from "./daemon/background.ts";
import { RuntimeLayout, stateHome, reloadSignalDir } from "./daemon/paths.ts";
import { ProcessRunner } from "./daemon/process-runner.ts";

export { RcBackground } from "./daemon/background.ts";
export { HandoverHold } from "./daemon/handover.ts";
export { windowlessCandidates } from "./daemon/interpreter.ts";
export { resolvePiRc, stateHome, reloadSignalDir } from "./daemon/paths.ts";
export { ProcessRunner };
export { DaemonSupervisor } from "./daemon/supervisor.ts";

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
		new RuntimeLayout().gcReapRequest(), (_name, path, requestId) => {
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
