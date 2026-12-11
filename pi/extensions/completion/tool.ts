/**
 * pi-daemon — the `tool_completion` resolver.
 *
 * The continuation a consumer calls when a tool answered with a pending
 * completion: it blocks until the daemon-owned operation is terminal and
 * returns that operation's real output and status. It is registered with
 * `codemode` exposure, so it is never declared to the model - only a
 * resolver holding an acknowledgment calls it.
 *
 * Reading the output here does not consume it: the session's background
 * watcher still delivers its own copy when the operation finishes, so both
 * consumers observe the same completion and only the caller answers.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import {
	ToolCompletionResolver,
	type CompletionParams,
	type CompletionTicketClient,
} from "./resolver.ts";
import type { CompletionResult } from "./result.ts";

export type { CompletionParams } from "./resolver.ts";

export class ToolCompletionTool {
	static readonly NAME = "tool_completion";

	private readonly resolver: ToolCompletionResolver;

	constructor(
		tickets: { client: CompletionTicketClient },
		waitSeconds: number,
	) {
		this.resolver = new ToolCompletionResolver(tickets.client, waitSeconds);
	}

	register(pi: ExtensionAPI): void {
		pi.registerTool({
			name: ToolCompletionTool.NAME,
			label: "tool completion",
			description:
				"Resolve a tool result that was an acknowledgment: waits for " +
				"the daemon-owned operation the producer started and returns " +
				"its real output and status. Called by tools that resolve " +
				"deferred results; it is not a model-facing tool.",
			parameters: Type.Object({
				version: Type.Number({
					description: "Completion schema version the caller " +
						"understands",
				}),
				payload: Type.Unknown({
					description: "The producer's opaque pending-completion " +
						"payload",
				}),
			}),
			// Callable through ctx.executeTool, never declared to the model.
			exposure: "codemode",
			annotations: { readOnlyHint: true, openWorldHint: false },
			execute: async (
				_toolCallId: string,
				params: CompletionParams,
				signal?: AbortSignal,
			) => this.execute(params, signal),
		});
	}

	/** Block for the operation, then report its output and its own status. */
	async execute(
		params: CompletionParams,
		signal?: AbortSignal,
	): Promise<CompletionResult> {
		return this.resolver.execute(params, signal);
	}

}
