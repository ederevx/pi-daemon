import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import type { RcBackground } from "./background.ts";
import { GcReapWatcher } from "./gc-reap.ts";
import { RuntimeLayout } from "./paths.ts";

/** Owns the daemon's reap offer and the `daemon_gc_reap` tool. */
export class GcReapCommand {
	/** The surfaced offer, and whether the run carrying it has begun. */
	private pending: { requestId: string; bound: boolean } | null = null;
	private running = false;
	private readonly watcher: GcReapWatcher;

	constructor(
		private readonly pi: ExtensionAPI,
		private readonly app: RcBackground,
	) {
		this.watcher = new GcReapWatcher(
			new RuntimeLayout().gcReapRequest(), (_name, path, requestId) => {
				// The turn this starts publishes its own busy state through
				// the agent_start hook, so the record never reads idle while
				// the agent answers the offer.
				this.pending = { requestId, bound: this.running };
				// A custom message, not a user prompt: pi takes an object
				// here, and a bare string reaches the model as an empty turn.
				void this.pi.sendMessage({
					customType: "daemon-gc-reap",
					display: true,
					content: "pi-daemon: this session has been detached and " +
						"model-idle past its reap window. Call the " +
						"`daemon_gc_reap` tool to answer this offer, or keep " +
						"working to stay alive; the request at `" + path +
						"` stays until the daemon consumes or withdraws it.",
				}, { triggerTurn: true, deliverAs: "steer" });
			});
	}

	/** Watch for a reap offer for the lifetime of the session runtime;
	 *  session_shutdown tears it down so a reload or session switch never
	 *  leaks a watcher. */
	start(): void {
		this.pi.on("session_start", async () => {
			this.pending = null;
			this.running = false;
			this.watcher.start();
		});
		this.pi.on("session_shutdown", async () => {
			this.pending = null;
			this.watcher.stop();
		});
	}

	/** Tie an offer to one agent run. Registered after the session hooks,
	 *  whose listener positions are part of their contract. */
	bindTurns(): void {
		this.pi.on("agent_start", async () => {
			this.running = true;
			if (this.pending) this.pending.bound = true;
		});
		this.pi.on("agent_settled", async () => {
			this.running = false;
			if (this.pending?.bound) this.pending = null;
		});
	}

	/** Register the one GC reaper tool: calling it answers the daemon's
	 *  offer, and only a positive answer ends this session. An unhosted
	 *  runtime, a stale offer or an unreachable daemon leaves it running. */
	register(): void {
		this.pi.registerTool({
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
			execute: async (_toolCallId, _params, _signal, _onUpdate, ctx) => {
				// Taken before the answer: one offer, one attempt. A refusal
				// hands the claim back, so nothing is left to retry.
				const offer = this.pending;
				this.pending = null;
				if (!offer) {
					return {
						content: [{
							type: "text",
							text: "no reap request is pending",
						}],
						details: undefined,
					};
				}
				if (!await this.app.acknowledgeGcReap(offer.requestId)) {
					return {
						content: [{
							type: "text",
							text: "the daemon did not accept this reap request; " +
								"the session stays running",
						}],
						details: undefined,
					};
				}
				ctx.shutdown();
				return {
					content: [{ type: "text", text: "reaping this session" }],
					details: undefined,
				};
			},
		});
	}
}
