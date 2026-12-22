import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { ToolGateEscapes } from "../guards/tool-gate-escapes.ts";
import type { RcBackground } from "./background.ts";
import { GcReapWatcher } from "./gc-reap.ts";
import { RuntimeLayout } from "./paths.ts";
import type { SessionTitle } from "./session-title.ts";

/** Owns the daemon's reap offer and the `daemon_gc_reap` tool. */
export class GcReapCommand {
	/** The surfaced offer: the daemon's request, whether the session
	 *  has been asked to answer it, and whether its run has started. */
	private pending: { requestId: string; path: string;
		surfaced: boolean; bound: boolean } | null = null;
	private running = false;
	/** How many turns this run has begun, so a second one closes the window. */
	private turns = 0;
	/** The runtime's context, held so an offer to an empty session can be
	 *  answered without a model turn. Reset on every session_start. */
	private ctx: any = null;
	/** Entry types that carry no conversation: a session made only of these
	 *  has nothing a model turn could save or a user could resume. */
	private static readonly INERT = new Set(["session", "session_info",
		"model_change", "thinking_level_change", "label", "custom"]);
	private readonly watcher: GcReapWatcher;

	constructor(
		private readonly pi: ExtensionAPI,
		private readonly app: RcBackground,
		private readonly title: SessionTitle,
	) {
		this.watcher = new GcReapWatcher(
			new RuntimeLayout().gcReapRequest(),
			(_name, path, requestId, answers) => {
				// An offer that lands mid-run is dropped: the run already in
				// progress raised no offer, so the turn it would have been
				// answered in is spent, and the daemon's next episode writes
				// a fresh one.
				if (this.running) return;
				this.pending = { requestId, path, surfaced: false,
					bound: false };
				if (answers.includes("empty") && this.empty()) {
					void this.answerEmpty();
					return;
				}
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
				"model-idle past its reap window. To answer this offer, call " +
				"`daemon_gc_reap` directly as your first tool call in this turn, with " +
				"`sessionName` set to a short description of this session's work; " +
				"it needs no pre_daemon, checklist or other prerequisite. Or keep " +
				"working to stay alive; the request at `" + offer.path +
				"` stays until the daemon consumes or withdraws it.",
		}, { triggerTurn: true, deliverAs: "steer" });
	}

	/** Whether this session holds nothing to lose: idle, no queued input,
	 *  no draft, and no entry that is conversation. Unreadable means no. */
	private empty(): boolean {
		const ctx = this.ctx;
		if (ctx === null) return false;
		try {
			if (ctx.isIdle?.() === false) return false;
			if (ctx.hasPendingMessages?.() === true) return false;
			const draft = ctx.ui?.getEditorText?.();
			if (typeof draft === "string" && draft.trim() !== "") return false;
			const entries = ctx.sessionManager?.getEntries?.();
			if (!Array.isArray(entries)) return false;
			return entries.every((entry: any) =>
				GcReapCommand.INERT.has(String(entry?.type)));
		} catch {
			return false;
		}
	}

	/** Answer an empty session's offer in code: no turn, no name, no
	 *  transcript. One offer, one attempt; a refusal leaves it running and
	 *  the daemon's next episode asks again. */
	private async answerEmpty(): Promise<void> {
		const offer = this.pending, ctx = this.ctx;
		if (offer === null || ctx === null || offer.surfaced || offer.bound) return;
		offer.surfaced = true;
		this.pending = null;
		if (!await this.app.acknowledgeGcReap(offer.requestId, true)) return;
		// Consented and fenced by the daemon; pi defers shutdown until idle,
		// so a run that slipped in during the answer still finishes and saves.
		ctx.shutdown?.();
	}

	/** Watch for a reap offer for the lifetime of the session runtime;
	 *  session_shutdown tears it down so a reload or session switch never
	 *  leaks a watcher. */
	start(): void {
		this.pi.on("session_start", async (_event, ctx) => {
			this.pending = null;
			this.running = false;
			this.turns = 0;
			this.ctx = ctx ?? null;
			this.watcher.start();
		});
		this.pi.on("session_shutdown", async () => {
			this.pending = null;
			this.ctx = null;
			this.watcher.stop();
		});
	}

	/** Tie an offer to one agent run. Registered after the session hooks,
	 *  whose listener positions are part of their contract. */
	bindTurns(): void {
		this.pi.on("before_agent_start", async (event) => {
			// pi fires this before every run it starts, ahead of the run's
			// first message, carrying the message the run was started from.
			// Only the run this offer's own message started may answer it;
			// any other run (a user prompt, another custom message, a stale
			// offer) takes the turn the offer was waiting for and spends it.
			// Steering into a running turn never reaches this hook, so it
			// can never bind.
			const offer = this.pending;
			if (offer === null || !offer.surfaced || offer.bound) return;
			const message = event?.messageType === "custom"
				? event.message : undefined;
			const details = message?.details as
				{ requestId?: unknown } | undefined;
			if (message?.customType === "daemon-gc-reap"
				&& details?.requestId === offer.requestId) {
				offer.bound = true;
				return;
			}
			this.pending = null;
		});
		this.pi.on("agent_start", async () => {
			this.running = true;
			this.turns = 0;
		});
		this.pi.on("turn_start", async () => {
			// Only the run's first turn may answer the offer it bound.
			this.turns += 1;
			if (this.turns > 1) this.spend();
		});
		this.pi.on("turn_end", async () => {
			this.spend();
		});
		this.pi.on("agent_settled", async () => {
			this.running = false;
			// A settled run leaves nothing to answer: an offer bound inside
			// it was consumed, and one whose turn passed is already spent.
			this.pending = null;
		});
	}

	/** Drop the offer the ended turn leaves behind. */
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
				"Answer a pi-daemon reap offer for this hosted session; the " +
				"session ends when the daemon accepts the answer.",
			promptGuidelines: [
				"Call daemon_gc_reap only in answer to a pi-daemon reap " +
					"request; it ends this session.",
			],
			parameters: Type.Object({
				sessionName: Type.String({
					description: "What this session is about, in 3 to 8 words. Used only " +
						"when the session has no name and no user prompt.",
				}),
			}),
			annotations: {
				readOnlyHint: false,
				// The offer may be answered only in the turn it raised, so no
				// other prerequisite may stand in front of it; the tool admits
				// nothing but the offer bound to this run.
				[ToolGateEscapes.KEY]: {
					version: ToolGateEscapes.VERSION,
					admits: ["daemon_gc_reap"],
				},
			},
			execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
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
				// Named before the answer: an accepted answer ends the session.
				if (this.title.owes(ctx)) {
					const refusal = this.title.apply(
						(params as { sessionName?: unknown }).sessionName);
					if (refusal !== undefined) {
						return {
							content: [{ type: "text",
								text: refusal + "; the session stays running" }],
							details: undefined,
							isError: true,
						};
					}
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
