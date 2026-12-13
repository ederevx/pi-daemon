/**
 * pi-daemon — the session-reach tools over agent-comms.
 *
 * `comms_sessions` lists what a node hosts and which conversations
 * `/resume` would offer there; `comms_reach` opens one, inspects one or ends
 * one; `comms_input` types into a hosted run; `comms_session_wait` holds on
 * one until it settles. Each tool owns its schema and handler; this class
 * composes them in registration order.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { CommsCli } from "./client.ts";
import type { CommsHoldOptions } from "./hold.ts";
import type { ProgressListener } from "./progress-feed.ts";
import { CommsSessionInputTool } from "./session-input.ts";
import { CommsSessionListTool } from "./session-list.ts";
import { CommsSessionReachTool } from "./session-reach.ts";
import { CommsSessionWaitTool } from "./session-wait.ts";

/** What the composition wires in: the hold's options, the progress feed
 *  it subscribes to, the width one streamed line keeps, and how many lines
 *  the tail shows and the hold keeps. */
export interface CommsSessionOptions extends CommsHoldOptions {
	/** Hand every progress line the receiver ingests to one listener. */
	subscribeProgress?: (listener: ProgressListener) => () => void;
	/** The most characters one streamed line keeps. */
	previewChars: number;
	/** Lines the tail shows and the hold keeps. */
	waitLiveLines: number;
	waitHistoryLines: number;
}

export class CommsSessionTools {
	static readonly SESSIONS = CommsSessionListTool.NAME;
	static readonly REACH = CommsSessionReachTool.NAME;
	static readonly INPUT = CommsSessionInputTool.NAME;
	static readonly WAIT = CommsSessionWaitTool.NAME;

	private readonly tools: Array<{ register(pi: ExtensionAPI): void }>;

	constructor(
		cli: CommsCli,
		options: CommsSessionOptions,
	) {
		this.tools = [
			new CommsSessionListTool(cli),
			new CommsSessionReachTool(cli),
			new CommsSessionInputTool(cli),
			new CommsSessionWaitTool(cli, options),
		];
	}

	/** Register the four tools with pi. */
	register(pi: ExtensionAPI): void {
		for (const tool of this.tools) tool.register(pi);
	}
}
