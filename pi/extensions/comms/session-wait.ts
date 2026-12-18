/**
 * pi-daemon — the `comms_session_wait` tool.
 *
 * Holds on one hosted session's run, streaming the state it publishes and
 * the progress it sends, until that run settles, ends, or the bound passes.
 * The daemon owns the settlement decision and the cursor; this tool only
 * renders what each observation reports and decides when to ask again. It is
 * read-only: it reads another session's run, never its mailbox.
 */

import type {
	ExtensionAPI,
	ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import type { CommsCli, CommsOutcome } from "./client.ts";
import { CommsArgv } from "./argv.ts";
import { CommsExit } from "./exit.ts";
import { CommsHold } from "./hold.ts";
import type {
	CommsSessionCursor,
	CommsSessionWaitParams,
	SessionObservation,
	SessionWaitResult,
	SessionWaitStatus,
} from "./protocol.ts";
import { SessionWaitFeed } from "./session-wait-feed.ts";
import {
	CommsToolOutput,
	type CommsToolResult,
	type CommsToolUpdate,
} from "./tool-output.ts";
import type { CommsSessionOptions } from "./session-tools.ts";
import { BoundedText } from "../shared/bounded-text.ts";

/** How one call ended before its result is rendered. */
interface WaitEnd {
	status: SessionWaitStatus | "failed";
	cursor?: CommsSessionCursor;
	nodeId?: string;
	reason?: string;
	verdict?: string;
	failed?: CommsOutcome;
}

export class CommsSessionWaitTool {
	static readonly NAME = "comms_session_wait";

	private readonly output = CommsToolOutput.session();

	constructor(
		private readonly cli: CommsCli,
		private readonly options: CommsSessionOptions,
	) {}

	register(pi: ExtensionAPI): void {
		pi.registerTool({
			name: CommsSessionWaitTool.NAME,
			label: "comms session wait",
			description:
				"Follow one hosted session's run over agent-comms until it " +
				"settles, ends, or the bound passes, streaming the state it " +
				"publishes and the progress lines it sends. Settlement is the " +
				"run's own completion record, not silence: a reload, a start " +
				"or a busy period never counts as one. Without a `cursor` the " +
				"wait starts now; pass the cursor `comms_input` or an earlier " +
				"wait returned to continue. A caller abort or a queued message " +
				"ends it early with what it saw and the cursor.",
			promptGuidelines: [
				"comms_session_wait is the only way to wait on agent-comms. " +
					"Never run `pi-comms wait`, `pi-comms session wait`, or a " +
					"sleep/poll loop in the shell - they are refused. Mail sent " +
					"to you is steered in on its own; to follow a session's run, " +
					"call comms_session_wait.",
			],
			parameters: Type.Object({
				name: Type.String({
					minLength: 1,
					description: "The hosted session's name.",
				}),
				node: Type.Optional(Type.String({
					minLength: 1,
					description: "The node hosting the session.",
				})),
				agentId: Type.Optional(Type.String({
					minLength: 1,
					description: "The peer's mailbox identity when different " +
						"from its session name.",
				})),
				cursor: Type.Optional(Type.Object({
					version: Type.Literal(2),
					nodeId: Type.String(),
					name: Type.String(),
					generation: Type.String(),
					run: Type.Integer({ minimum: 0 }),
					seq: Type.Integer({ minimum: 0 }),
					targetRun: Type.Integer({ minimum: 1 }),
				})),
				timeoutSeconds: Type.Optional(Type.Integer({
					minimum: 0,
					// Node's timers hold a signed 32-bit delay and expire at
					// once beyond it, so the bound stops at the largest whole
					// second it can carry.
					maximum: 0x7fffffff / 1000 | 0,
					description: "Bound the entire call, in whole seconds. " +
						"Zero takes one observation.",
				})),
			}, { additionalProperties: false }),
			annotations: { readOnlyHint: true, openWorldHint: true },
			execute: async (id, params, signal, update, ctx) =>
				this.wait(id, params as CommsSessionWaitParams, signal, update,
					ctx),
		});
	}

	/** Follow one run until it settles, ends, or the call stops short. */
	private async wait(
		callId: string,
		params: CommsSessionWaitParams,
		signal: AbortSignal | undefined,
		onUpdate: CommsToolUpdate | undefined,
		ctx: ExtensionToolContext | undefined,
	): Promise<CommsToolResult> {
		// A steer already queued ends the wait now: the message it carries
		// is the answer, and a later wait continues from the cursor.
		const refused = CommsHold.refused(signal, ctx);
		if (refused) {
			return this.answer(params, CommsSessionWaitTool.detached(
				refused, params.cursor), undefined);
		}
		// This invocation is the one the record names while it holds, so the
		// peer sees which wait is blocking rather than an anonymous one.
		const hold = new CommsHold(signal, ctx, {
			...this.options,
			setWaitState: (waiting) =>
				this.options.setWaitState?.(waiting, callId),
		});
		const feed = new SessionWaitFeed(
			params.name,
			(text) => {
				try {
					onUpdate?.({
						content: [{ type: "text", text }],
						details: {
							state: feed.state,
							waitedSeconds: Math.round(hold.elapsed() / 1000),
						},
					});
				} catch {
					// The host callback must never break the wait.
				}
			},
			params.agentId ?? params.name,
			{
				lineChars: this.options.previewChars,
				liveLines: this.options.waitLiveLines,
				historyLines: this.options.waitHistoryLines,
			},
			hold.startedAt,
			params.cursor?.nodeId,
			params.cursor,
		);
		const unsubscribe = this.options.subscribeProgress?.((notice) => {
			if (!feed.accepts(notice)) return;
			feed.notice(notice);
			feed.publish();
		});
		let end: WaitEnd;
		try {
			end = await hold.run(
				() => feed.publish(),
				(heldSignal) => this.follow(params, feed, hold, heldSignal),
			);
		} finally {
			unsubscribe?.();
			feed.close();
		}
		// The hold owns why it stopped: a deadline is a timeout, and a
		// caller abort or a queued message detaches the wait.
		const stopped = hold.stopped();
		if (stopped) end = CommsSessionWaitTool.detached(stopped, end.cursor);
		else if (hold.expired() && end.status === "detached")
			end = { ...end, status: "timed-out" };
		return this.answer(params, end, feed, hold);
	}

	/** One observation after another until the run answers or the bound
	 *  passes: each is one held request, answered when the run changes. */
	private async follow(
		params: CommsSessionWaitParams,
		feed: SessionWaitFeed,
		hold: CommsHold,
		signal: AbortSignal,
	): Promise<WaitEnd> {
		let cursor = params.cursor;
		let nodeId: string | undefined;
		// The CLI's wire flag and the hold's own deadline take
		// milliseconds; the call is bounded in seconds.
		const budgetMs = params.timeoutSeconds === undefined
			? undefined : params.timeoutSeconds * 1000;
		// Zero is one observation, not a deadline that would cut it short.
		const once = budgetMs === 0;
		let deadline = budgetMs === undefined || once ? undefined
			: hold.startedAt + budgetMs;
		if (deadline !== undefined) hold.setDeadline(deadline);
		for (;;) {
			const timeoutMs = once ? 0
				: deadline === undefined ? undefined
					: Math.max(0, Math.round(deadline - performance.now()));
			const outcome = await this.cli.run(CommsSessionWaitTool.NAME,
				CommsArgv.sessionWait({
					node: params.node,
					name: params.name,
					cursor,
					timeoutMs,
				}),
				{ signal });
			if (hold.expired()) return { status: "timed-out", cursor, nodeId };
			if (signal.aborted) return { status: "detached", cursor, nodeId };
			const page = outcome.answer as SessionObservation | undefined;
			// Expired evidence is a declined observation, not a failure: it
			// still carries the page's node and cursor.
			const declined = page?.status === "cursor-expired";
			if (!page || (!declined && outcome.exitCode !== CommsExit.OK &&
					outcome.exitCode !== CommsExit.TIMED_OUT)) {
				return { status: "failed", cursor, nodeId, failed: outcome };
			}
			// Only a page about this run may continue it or settle it: a
			// provider answering for another run leaves the wait where it was.
			if (!feed.observe(page)) {
				// The page itself is never carried out: it describes a run
				// this wait does not follow, so its verdict, cursor and
				// command stay where they came from.
				return { status: "failed", cursor, nodeId,
					failed: { ...outcome, answer: undefined },
					reason: "another run answered" };
			}
			cursor = page.cursor ?? cursor;
			nodeId = page.nodeId ?? nodeId;
			// The serving node's own limit bounds a wait that named none.
			if (!once && deadline === undefined && page.maxWaitMs) {
				deadline = hold.startedAt + page.maxWaitMs;
				hold.setDeadline(deadline);
			}
			feed.publish();
			const ended = CommsSessionWaitTool.ended(page, cursor, nodeId);
			if (ended) return ended;
			if (once) {
				return {
					status: "timed-out", cursor, nodeId,
					reason: page.started ? undefined : "not-started",
				};
			}
			if (deadline !== undefined && performance.now() >= deadline) {
				return {
					status: "timed-out", cursor, nodeId,
					reason: page.started ? undefined : "not-started",
				};
			}
		}
	}

	/** What one observation settles: an ending, or nothing yet. */
	private static ended(
		page: SessionObservation,
		cursor: CommsSessionCursor | undefined,
		nodeId: string | undefined,
	): WaitEnd | undefined {
		if (page.status === "ended") {
			return { status: "ended", cursor, nodeId, reason: page.reason,
				verdict: page.verdict };
		}
		if (page.status === "cursor-expired") {
			// Evidence older than the peer retains proves nothing about the
			// run, so it is an ending of its own rather than a settlement.
			return { status: "cursor-expired", cursor: page.cursor ?? cursor,
				nodeId: page.nodeId ?? nodeId, reason: "cursor-expired" };
		}
		if (page.outcome) return { status: page.outcome, cursor, nodeId };
		if (page.status === "timed-out") {
			return { status: "timed-out", cursor, nodeId, reason: page.reason };
		}
		return undefined;
	}

	/** Render one end: the failure, or the run's outcome and its cursor. */
	private answer(
		params: CommsSessionWaitParams,
		end: WaitEnd,
		feed?: SessionWaitFeed,
		hold?: CommsHold,
	): CommsToolResult {
		const result: SessionWaitResult = {
			status: end.status === "failed" ? "ended" : end.status,
			name: params.name,
			nodeId: end.nodeId ?? feed?.nodeId,
			state: feed?.state,
			cursor: end.cursor ?? feed?.cursor,
			reason: end.status === "failed"
				? end.reason ?? "unavailable" : end.reason,
			verdict: end.verdict,
			started: feed?.started ?? false,
			waitedSeconds: Math.round((hold?.elapsed() ?? 0) / 1000),
		};
		const text = feed
			? feed.result(result, BoundedText.TEXT_CHARS)
			: CommsSessionWaitTool.headline(result);
		if (end.failed) {
			return this.output.failure(end.failed, { cursor: result.cursor },
				text);
		}
		return {
			content: [{ type: "text", text }],
			structuredContent: result,
			details: { ...result },
		};
	}

	/** The one-line answer a wait that never held has to give. */
	private static headline(result: SessionWaitResult): string {
		if (result.status === "detached") {
			return result.reason === "steer"
				? "comms_session_wait yielded: a message is queued; read it now."
				: "comms_session_wait aborted: nothing was taken from the run.";
		}
		return `${result.name} ${result.status}.`;
	}

	/** An early stop: nothing taken, nothing lost. */
	private static detached(
		stoppedBy: "yield" | "abort",
		cursor?: CommsSessionCursor,
	): WaitEnd {
		return {
			status: "detached",
			cursor,
			reason: stoppedBy === "yield" ? "steer" : "abort",
		};
	}
}
