/**
 * pi-daemon — the `comms_input` tool.
 *
 * Types into a hosted session: the text reaches that run's terminal as
 * input, exactly as a keyboard attached there would send it.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import type { CommsCli } from "./client.ts";
import { CommsArgv } from "./argv.ts";
import type { CommsInputParams } from "./protocol.ts";
import {
	CommsToolOutput,
	type CommsToolResult,
} from "./tool-output.ts";

export class CommsSessionInputTool {
	static readonly NAME = "comms_input";

	private readonly output = CommsToolOutput.session();

	constructor(private readonly cli: CommsCli) {}

	register(pi: ExtensionAPI): void {
		pi.registerTool({
			name: CommsSessionInputTool.NAME,
			label: "comms input",
			description:
				"Type into a session over agent-comms: the text is delivered to " +
				"that run's terminal as input, exactly as if a keyboard attached " +
				"there sent it. The session must be live on `node`, or here.",
			parameters: Type.Object({
				name: Type.String({ description: "The hosted session's name." }),
				text: Type.String({
					description: "The text to type; add \\r yourself to submit.",
				}),
				node: Type.Optional(Type.String({
					description: "Type into that peer's session.",
				})),
			}),
			annotations: { readOnlyHint: false, openWorldHint: true },
			execute: async (_id, params, signal) =>
				this.input(params as CommsInputParams, signal),
		});
	}

	private async input(
		params: CommsInputParams,
		signal: AbortSignal | undefined,
	): Promise<CommsToolResult> {
		const outcome = await this.cli.run(
			CommsSessionInputTool.NAME, CommsArgv.input(params), { signal });
		return this.output.result(outcome);
	}
}
