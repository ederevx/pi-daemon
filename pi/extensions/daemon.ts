/**
 * pi-daemon extension entry point, split into the owners under daemon/.
 * The composition and event order move here as each owner lands.
 */

import { mkdirSync, readFileSync, rmSync, watch } from "node:fs";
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
import { RcBackground } from "./daemon/background.ts";
import { commandArgs } from "./daemon/command-args.ts";
import { RuntimeLayout, stateHome } from "./daemon/paths.ts";
import { ProcessRunner } from "./daemon/process-runner.ts";
import { ReloadCommand } from "./daemon/reload-command.ts";

export { RcBackground } from "./daemon/background.ts";
export { commandArgs };
export { HandoverHold } from "./daemon/handover.ts";
export { windowlessCandidates } from "./daemon/interpreter.ts";
export { resolvePiRc, stateHome, reloadSignalDir } from "./daemon/paths.ts";
export { ProcessRunner };
export { HostedReloadWatcher } from "./daemon/reload-watcher.ts";
export { DaemonSupervisor } from "./daemon/supervisor.ts";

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
