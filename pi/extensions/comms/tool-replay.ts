/**
 * pi-daemon — the `comms_replay` tool.
 *
 * Reads the mailbox from a cursor, or follows every page with `all`, and
 * ingests whatever mail the page carries.
 */

import type {
	ExtensionAPI,
	ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import type { CommsCli } from "./client.ts";
import { CommsArgv } from "./argv.ts";
import type { CommsReplayParams } from "./protocol.ts";
import type { CommsToolIntake } from "./tool-intake.ts";
import {
	CommsToolOutput,
	type CommsToolResult,
} from "./tool-output.ts";

export class CommsReplayTool {
	static readonly NAME = "comms_replay";

	private readonly output = CommsToolOutput.mail();

	constructor(
		private readonly cli: CommsCli,
		private readonly intake: CommsToolIntake,
	) {}

	register(pi: ExtensionAPI): void {
		pi.registerTool({
			name: CommsReplayTool.NAME,
			label: "comms replay",
			description:
				"Read the agent-comms mailbox from a cursor, or with `all` " +
				"follow every page. Returns the page(s) and the cursor.",
			parameters: Type.Object({
				after: Type.Optional(Type.Integer({
					description: "Read the mailbox after this sequence.",
				})),
				limit: Type.Optional(Type.Integer({
					description: "At most this many messages per page.",
				})),
				all: Type.Optional(Type.Boolean({
					description: "Follow every page from the cursor.",
				})),
				node: Type.Optional(Type.String({
					description: "Read the mailbox kept for this agent there.",
				})),
			}),
			annotations: { readOnlyHint: true, openWorldHint: false },
			execute: async (
				_toolCallId, params: CommsReplayParams, signal, _update, ctx,
			) => this.replay(params, signal, ctx),
		});
	}

	private async replay(
		params: CommsReplayParams,
		signal: AbortSignal | undefined,
		ctx: ExtensionToolContext | undefined,
	): Promise<CommsToolResult> {
		const outcome = await this.cli.run(
			CommsReplayTool.NAME, CommsArgv.replay(params), { signal });
		const report = await this.intake.take(outcome, ctx);
		return this.output.result(outcome, {
			presented: this.intake.presented(report, ctx),
		});
	}
}
