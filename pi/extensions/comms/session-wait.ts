/**
 * pi-daemon — the `comms_session_wait` tool.
 *
 * Holds on one hosted session, streaming what it does, until it settles,
 * ends, or the bound passes. It is read-only, so it never takes the
 * mailbox lease the receiver owns.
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
import type { CommsSessionWaitParams } from "./protocol.ts";
import { SessionWaitFeed, type SessionWaitPage } from "./session-wait-feed.ts";
import {
	CommsToolOutput,
	type CommsToolResult,
	type CommsToolUpdate,
} from "./tool-output.ts";
import type { CommsSessionOptions } from "./session-tools.ts";
import { BoundedText } from "../shared/bounded-text.ts";

/** How one call's chain of held pages ended. */
interface WaitEnd {
	status: string;
	cursor?: unknown;
	nodeId?: string;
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
				"Wait on a hosted session over agent-comms, streaming what it " +
				"does - its prompts, replies, tool calls and results, read from " +
				"its conversation - until it settles (its turn ends: idle or " +
				"waiting), its run ends, or `timeoutMs` passes (the service's " +
				"own wait limit when omitted). Without a `cursor` the wait " +
				"starts now; pass the cursor `comms_input` returned to see the " +
				"turn that input starts, or a previous wait's to continue. A " +
				"caller abort or a queued message ends it early with what it " +
				"saw and the cursor.",
			parameters: Type.Object({
				name: Type.String({ description: "The hosted session's name." }),
				cursor: Type.Optional(Type.Unknown({
					description: "The cursor `comms_input` or an earlier wait " +
						"returned; omit to start now.",
				})),
				timeoutMs: Type.Optional(Type.Integer({
					minimum: 0,
					description: "Bound the whole wait; the service's own wait " +
						"limit when omitted.",
				})),
				node: Type.Optional(Type.String({
					description: "Wait on that peer's session.",
				})),
			}),
			annotations: { readOnlyHint: true, openWorldHint: true },
			execute: async (_id, params, signal, update, ctx) =>
				this.wait(params as CommsSessionWaitParams, signal, update, ctx),
		});
	}

	/** Hold on one session until it settles, streaming what it does. */
	private async wait(
		params: CommsSessionWaitParams,
		signal: AbortSignal | undefined,
		onUpdate: CommsToolUpdate | undefined,
		ctx: ExtensionToolContext | undefined,
	): Promise<CommsToolResult> {
		// A steer already queued ends the wait now: the message it carries
		// is the answer, and a later wait continues from the cursor.
		const refused = CommsHold.refused(signal, ctx);
		if (refused) return CommsSessionWaitTool.stopped(refused);
		const hold = new CommsHold(signal, ctx, this.options);
		const feed = new SessionWaitFeed(params.name, (text) => {
			try {
				onUpdate?.({
					content: [{ type: "text", text }],
					details: {
						waitedMs: Math.round(hold.elapsed()),
					},
				});
			} catch {
				// The host callback must never break the wait.
			}
		}, hold.startedAt);
		let end: WaitEnd = { status: "stopped" };
		try {
			end = await hold.run(
				() => feed.publish(),
				(heldSignal) =>
					this.follow(params, feed, heldSignal, hold.startedAt),
			);
		} finally {
			feed.close();
		}
		const stopped = hold.stopped();
		if (stopped) {
			return CommsSessionWaitTool.stopped(stopped, feed, end.cursor);
		}
		if (end.failed) {
			return this.output.failure(end.failed, { cursor: end.cursor },
				feed.result("failed", end.cursor, BoundedText.TEXT_CHARS));
		}
		return {
			content: [{
				type: "text",
				text: feed.result(end.status, end.cursor,
					BoundedText.TEXT_CHARS),
			}],
			structuredContent: {
				status: end.status, name: params.name,
				nodeId: end.nodeId, state: feed.state, cursor: end.cursor,
			},
			details: {
				status: end.status,
				state: feed.state,
				cursor: end.cursor,
				waitedMs: Math.round(hold.elapsed()),
			},
		};
	}

	/** Page after page until the session settles, ends, or the bound passes:
	 *  each page is one held request, answered as soon as there is news. */
	private async follow(
		params: CommsSessionWaitParams,
		feed: SessionWaitFeed,
		signal: AbortSignal,
		startedAt: number,
	): Promise<WaitEnd> {
		let cursor = params.cursor;
		let nodeId: string | undefined;
		let deadline = params.timeoutMs === undefined
			? undefined : startedAt + params.timeoutMs;
		for (;;) {
			const timeoutMs = deadline === undefined ? undefined
				: Math.max(0, Math.round(deadline - performance.now()));
			const outcome = await this.cli.run(CommsSessionWaitTool.NAME,
				CommsArgv.sessionWait({ ...params, cursor, timeoutMs }),
				{ signal });
			if (signal.aborted) return { status: "stopped", cursor, nodeId };
			const page = outcome.answer as SessionWaitPage | undefined;
			// A hold that found nothing is a page, not a failure.
			if (!page || (outcome.exitCode !== CommsExit.OK &&
					outcome.exitCode !== CommsExit.TIMED_OUT)) {
				return { status: "failed", cursor, nodeId, failed: outcome };
			}
			cursor = page.cursor;
			nodeId = page.nodeId;
			// The serving node's own limit bounds a wait that named none.
			deadline ??= startedAt + (page.maxWaitMs ?? 0);
			feed.add(page);
			feed.publish();
			if (page.status === "ended") {
				return { status: "ended", cursor, nodeId };
			}
			if (!page.more && feed.settled()) {
				return { status: "settled", cursor, nodeId };
			}
			if (performance.now() >= deadline) {
				return { status: "timed-out", cursor, nodeId };
			}
		}
	}

	/** An early stop: nothing taken, nothing lost. */
	private static stopped(
		stoppedBy: "yield" | "abort",
		feed?: SessionWaitFeed,
		cursor?: unknown,
	): CommsToolResult {
		const head = stoppedBy === "yield"
			? "comms_session_wait yielded: a message is queued; read it now."
			: "comms_session_wait aborted: nothing was taken from the run.";
		return {
			content: [{
				type: "text",
				text: feed ? `${head}\n` +
					feed.result(stoppedBy, cursor, BoundedText.TEXT_CHARS)
					: head,
			}],
			structuredContent: { status: "yielded", stoppedBy, cursor },
			details: { stoppedBy, cursor },
		};
	}
}
