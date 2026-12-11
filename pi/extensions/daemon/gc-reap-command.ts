import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import type { RcBackground } from "./background.ts";
import { GcReapWatcher } from "./gc-reap.ts";
import { RuntimeLayout } from "./paths.ts";

/** Owns the daemon's reap offer and the `daemon_gc_reap` tool. */
export class GcReapCommand {
	/** The surfaced offer: the daemon's request, whether the session
	 *  has been asked to answer it, and whether its turn has begun. */
	private pending: { requestId: string; path: string;
		surfaced: boolean; bound: boolean } | null = null;
	private running = false;
	/** Whether this run's initiating prompt has passed: only it can be the
	 *  courtesy turn, never steering delivered later in the run. */
	private opened = false;
	/** How many turns this run has begun, so a second one closes the window. */
	private turns = 0;
	private readonly watcher: GcReapWatcher;

	constructor(
		private readonly pi: ExtensionAPI,
		private readonly app: RcBackground,
	) {
		this.watcher = new GcReapWatcher(
			new RuntimeLayout().gcReapRequest(), (_name, path, requestId) => {
				// An offer that lands mid-run is dropped: the run already in
				// progress raised no offer, so the turn it would have been
				// answered in is spent, and the daemon's next episode writes
				// a fresh one.
				if (this.running) return;
				this.pending = { requestId, path, surfaced: false,
					bound: false };
				this.surface();
			});
	}

	/** Ask an idle session to answer the offer it is holding. */
	private surface(): void {
		const offer = this.pending;
		if (this.running || offer === null || offer.surfaced
			|| offer.bound) return;
		offer.surfaced = true;
		// A custom message, not a user prompt: pi takes an object here,
		// and a bare string reaches the model as an empty turn.
		// The request id rides with the message: the turn it starts is
		// proven to be this offer's own by the message it was started from.
		void this.pi.sendMessage({
			customType: "daemon-gc-reap",
			display: true,
			details: { requestId: offer.requestId },
			content: "pi-daemon: this session has been detached and " +
				"model-idle past its reap window. Call the " +
				"`daemon_gc_reap` tool to answer this offer, or keep " +
				"working to stay alive; the request at `" + offer.path +
				"` stays until the daemon consumes or withdraws it.",
		}, { triggerTurn: true, deliverAs: "steer" });
	}

	/** Watch for a reap offer for the lifetime of the session runtime;
	 *  session_shutdown tears it down so a reload or session switch never
	 *  leaks a watcher. */
	start(): void {
		this.pi.on("session_start", async () => {
			this.pending = null;
			this.running = false;
			this.opened = false;
			this.turns = 0;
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
		this.pi.on("message_start", async (event) => {
			const message = event?.message;
			// A settled window or a declaration pi wrote itself is not the
			// prompt this run was started from.
			if (this.opened || message?.role === "system") return;
			this.opened = true;
			if (message?.role !== "custom"
				|| message.customType !== "daemon-gc-reap") return;
			// The offer is bound by the very message that started this run:
			// another source's custom message leaves it unbound.
			const offer = this.pending;
			if (offer && message.details?.requestId === offer.requestId) {
				offer.bound = true;
			}
		});
		this.pi.on("before_agent_start", async () => {
			// A user prompt is the one run no custom message starts: it takes
			// the turn the offer was waiting for, so the offer is spent
			// unasked rather than answered by that turn.
			if (this.pending?.surfaced && !this.pending.bound) {
				this.pending = null;
			}
		});
		this.pi.on("agent_start", async () => {
			this.running = true;
			this.opened = false;
			this.turns = 0;
		});
		this.pi.on("turn_start", async () => {
			// A second turn is work this run had already begun: whatever it
			// delivers is steering, not the prompt that started the run, and
			// an offer the first turn bound is spent unanswered.
			this.turns += 1;
			if (this.turns > 1) {
				this.opened = true;
				this.spend();
			}
		});
		this.pi.on("turn_end", async () => {
			// The model turn that could answer the offer has ended. An offer
			// it left unanswered is spent, so no later turn answers it.
			this.spend();
		});
		this.pi.on("before_provider_request", async () => {
			// The model began answering: the initiating prompt is behind us.
			this.opened = true;
		});
		this.pi.on("agent_settled", async () => {
			this.running = false;
			// A settled run leaves nothing to answer: an offer bound inside
			// it was consumed, and one whose turn passed is already spent.
			this.pending = null;
		});
	}

	/** Drop an offer the model turn that could answer it has left behind. */
	private spend(): void {
		if (this.pending?.bound) this.pending = null;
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
				const offer = this.pending;
				if (offer === null) {
					return {
						content: [{
							type: "text",
							text: "no reap request is pending",
						}],
						details: undefined,
					};
				}
				if (!offer.bound) {
					// Only the turn the offer raised may answer it, and the
					// offer stays pending for that turn.
					return {
						content: [{
							type: "text",
							text: "this turn did not raise the reap request; " +
								"the session stays running",
						}],
						details: undefined,
					};
				}
				// Taken before the answer: one offer, one attempt. A refusal
				// hands the claim back, so nothing is left to retry.
				this.pending = null;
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
