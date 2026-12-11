/**
 * pi-daemon — the `comms_wait` tool.
 *
 * Holds for mail, bounded by the service's own timeout. The hold publishes
 * the waiting state, streams elapsed time, yields on a queued message, and
 * parks the background receiver for the local mailbox so one hold is ever
 * in it.
 */

import type {
	ExtensionAPI,
	ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import type { CommsCli } from "./client.ts";
import { CommsArgv } from "./argv.ts";
import { CommsExit } from "./exit.ts";
import { CommsHold } from "./hold.ts";
import type { CommsWaitParams } from "./protocol.ts";
import type { CommsToolIntake } from "./tool-intake.ts";
import {
	CommsToolOutput,
	type CommsToolResult,
	type CommsToolUpdate,
} from "./tool-output.ts";
import type { CommsToolOptions } from "./tools.ts";

/** Why one foreground wait stopped. */
type WaitStopReason = "message" | "timeout" | "yield" | "abort" | "closed";

export class CommsWaitTool {
	static readonly NAME = "comms_wait";

	private readonly output = CommsToolOutput.mail();

	constructor(
		private readonly cli: CommsCli,
		private readonly intake: CommsToolIntake,
		private readonly options: CommsToolOptions,
	) {}

	register(pi: ExtensionAPI): void {
		pi.registerTool({
			name: CommsWaitTool.NAME,
			label: "comms wait",
			description:
				"Hold until agent-comms mail arrives, bounded by the service's " +
				"own wait timeout, and return the page and its cursor. Ends on " +
				"the first mail, a caller abort, or a queued message; the wait " +
				"continues from the mailbox's receive cursor when none is named. " +
				"An empty wait is a page with no messages, not an error.",
			parameters: Type.Object({
				after: Type.Optional(Type.Integer({
					description: "Read the mailbox after this sequence.",
				})),
				limit: Type.Optional(Type.Integer({
					description: "At most this many messages in the page.",
				})),
				timeoutMs: Type.Optional(Type.Integer({
					minimum: 0,
					description: "How long the service may hold the request.",
				})),
				node: Type.Optional(Type.String({
					description: "Wait on the mailbox kept for this agent there.",
				})),
			}),
			annotations: { readOnlyHint: true, openWorldHint: false },
			execute: async (
				_toolCallId, params: CommsWaitParams, signal, onUpdate, ctx,
			) => this.wait(params, signal, onUpdate, ctx),
		});
	}

	private async wait(
		params: CommsWaitParams,
		signal: AbortSignal | undefined,
		onUpdate: CommsToolUpdate | undefined,
		ctx: ExtensionToolContext | undefined,
	): Promise<CommsToolResult> {
		// A steer already queued ends the wait now: the mail it carries
		// is the answer.
		const refused = CommsHold.refused(signal, ctx);
		if (refused) return this.stoppedWait(refused);
		// One hold per mailbox: take the mailbox lease before the
		// foreground hold, and release it in `finally` — only the owning
		// call's release stands the receiver up again.
		const parksReceiver = !params.node
			&& this.options.delivery?.active() === true;
		let release: (() => void) | undefined;
		if (parksReceiver) {
			try {
				release = await this.options.delivery?.acquireMailbox(signal);
			} catch (error) {
				if (signal?.aborted) return this.stoppedWait("abort");
				throw error;
			}
		}
		const ended = CommsHold.refused(signal, ctx);
		if (ended) {
			release?.();
			return this.stoppedWait(ended);
		}
		try {
			return await this.hold(params, signal, onUpdate, ctx);
		} finally {
			release?.();
		}
	}

	/** One foreground hold: the CLI long-poll, streamed elapsed time,
	 *  publish waiting state, early yield on queued mail. */
	private async hold(
		params: CommsWaitParams,
		signal: AbortSignal | undefined,
		onUpdate: CommsToolUpdate | undefined,
		ctx: ExtensionToolContext | undefined,
	): Promise<CommsToolResult> {
		// Without a named position the hold continues where the mailbox's
		// receive cursor stands, so history is never replayed as new mail.
		const effective: CommsWaitParams = params.after === undefined
			&& params.node === undefined
			&& this.options.delivery
			? { ...params, after: this.options.delivery.cursorHint() }
			: params;
		const hold = new CommsHold(signal, ctx, this.options);
		const outcome = await hold.run(
			() => onUpdate?.({
				content: [{
					type: "text",
					text: `Waiting for agent-comms mail (` +
						`${Math.floor(hold.elapsed() / 1000)}s)`,
				}],
				details: {
					stoppedBy: undefined,
					waitedMs: Math.round(hold.elapsed()),
				},
			}),
			(heldSignal) => this.cli.run(
				CommsWaitTool.NAME, CommsArgv.wait(effective),
				{ signal: heldSignal }),
		);
		// Early stop, or a genuine CLI failure: no answer of record. The
		// wait already ended, so the elapsed time is still the truth.
		const stopped = hold.stopped();
		if (stopped) {
			return this.stoppedWait(stopped, Math.round(hold.elapsed()));
		}
		const badChild = outcome.killed || outcome.exitCode === null;
		if (badChild) {
			return this.output.result(outcome, {
				stoppedBy: "closed" as WaitStopReason,
			});
		}
		const report = await this.intake.take(outcome, ctx, {
			node: params.node,
			live: params.after === undefined,
		});
		const answer = outcome.answer as { messages?: unknown[] } | undefined;
		const delivered = outcome.exitCode === CommsExit.OK
			&& Array.isArray(answer?.messages) && answer.messages.length > 0;
		const empty = outcome.exitCode === CommsExit.TIMED_OUT
			|| (outcome.exitCode === CommsExit.OK && answer?.messages !== undefined
				&& Array.isArray(answer.messages) && answer.messages.length === 0);
		const stoppedBy: WaitStopReason = delivered ? "message" : "timeout";
		return this.output.result(outcome, {
			stoppedBy,
			waitedMs: Math.round(hold.elapsed()),
			...(report ? { presented: report.presented } : {}),
		}, empty || outcome.exitCode === CommsExit.OK);
	}

	/** An early stop: no mail taken, nothing lost; a stop that ended a
	 *  hold still reports how long it held. */
	private stoppedWait(
		stoppedBy: "yield" | "abort",
		waitedMs = 0,
	): CommsToolResult {
		return {
			content: [{
				type: "text",
				text: stoppedBy === "yield"
					? "comms_wait yielded: a message was already queued; read it now."
					: "comms_wait aborted before the hold began.",
			}],
			structuredContent: { status: "yielded", stoppedBy },
			details: { stoppedBy, waitedMs },
		};
	}
}
