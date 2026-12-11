/**
 * pi-daemon — the `comms_send` tool.
 *
 * One direct message: a string payload travels as text, any other JSON value
 * as the positional, and an accepted or queued send is recorded on the
 * branch so the session shows its own mail as it moved.
 */

import { randomUUID } from "node:crypto";
import type {
	ExtensionAPI,
	ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import type { CommsCli, CommsOutcome } from "./client.ts";
import { CommsAnswer } from "./answer.ts";
import { CommsArgv } from "./argv.ts";
import { CommsExit } from "./exit.ts";
import type { CommsMessageLog } from "./message-log.ts";
import type { CommsSendParams } from "./protocol.ts";
import {
	CommsToolOutput,
	type CommsToolResult,
} from "./tool-output.ts";

export class CommsSendTool {
	static readonly NAME = "comms_send";

	private readonly output = CommsToolOutput.mail();

	constructor(
		private readonly cli: CommsCli,
		private readonly log: CommsMessageLog,
	) {}

	register(pi: ExtensionAPI): void {
		pi.registerTool({
			name: CommsSendTool.NAME,
			label: "comms send",
			description:
				"Send one direct agent-comms message to another agent through " +
				"the pi-daemon service. A string payload is sent as plain text; " +
				"any other value travels as JSON.",
			parameters: Type.Object({
				to: Type.String({ description: "The recipient agent id." }),
				payload: Type.Unknown({
					description: "A JSON value; a string is sent as plain text.",
				}),
				node: Type.Optional(Type.String({
					description: "The recipient's node (default: this node).",
				})),
				at: Type.Optional(Type.String({
					description: "Run the send where that peer is, as this agent.",
				})),
				requestId: Type.Optional(Type.String({
					description: "Reuse this id to retry one send safely.",
				})),
				kind: Type.Optional(Type.String({
					description: "The message kind (default: message).",
				})),
			}),
			annotations: { readOnlyHint: false, openWorldHint: false },
			execute: async (
				_toolCallId, params: CommsSendParams, signal, _onUpdate, ctx,
			) => this.send(params, signal, ctx),
		});
	}

	private async send(
		params: CommsSendParams,
		signal?: AbortSignal,
		ctx?: ExtensionToolContext,
	): Promise<CommsToolResult> {
		const requestId = params.requestId || randomUUID();
		const argv = CommsArgv.send({ ...params, requestId });
		const outcome = await this.cli.run(CommsSendTool.NAME, argv, { signal });
		const recorded = this.logSend(params, requestId, outcome, ctx);
		return this.output.result(
			outcome,
			{ requestId, recorded },
			outcome.exitCode === CommsExit.OK,
		);
	}

	/** Record a send the service accepted or queued, so the session
	 *  shows its own mail as it moved; a failed send is kept out of the
	 *  log and stays a tool error. */
	private logSend(
		params: CommsSendParams,
		requestId: string,
		outcome: CommsOutcome,
		ctx?: ExtensionToolContext,
	): boolean {
		const status = CommsAnswer.sendStatus(outcome.answer);
		if (!status) return false;
		return this.log.sent({
			to: { agentId: params.to, nodeId: params.node ?? "" },
			kind: params.kind,
			requestId,
			payload: params.payload,
			status,
		}, ctx);
	}
}
