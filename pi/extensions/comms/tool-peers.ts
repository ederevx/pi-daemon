/**
 * pi-daemon — the `peers` tool.
 *
 * Lists the agent-comms peers this node, or the named peer, is configured
 * to reach.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import type { CommsCli } from "./client.ts";
import { CommsArgv } from "./argv.ts";
import type { CommsPeersParams } from "./protocol.ts";
import {
	CommsToolOutput,
	type CommsToolResult,
} from "./tool-output.ts";

export class CommsPeersTool {
	static readonly NAME = "peers";

	private readonly output = CommsToolOutput.mail();

	constructor(private readonly cli: CommsCli) {}

	register(pi: ExtensionAPI): void {
		pi.registerTool({
			name: CommsPeersTool.NAME,
			label: "peers",
			description:
				"List the agent-comms peers this node is configured to reach.",
			parameters: Type.Object({
				node: Type.Optional(Type.String({
					description: "List the peers that node is configured to reach.",
				})),
			}),
			annotations: { readOnlyHint: true, openWorldHint: false },
			execute: async (_toolCallId, params, signal) =>
				this.peers(params as CommsPeersParams, signal),
		});
	}

	private async peers(
		params: CommsPeersParams,
		signal?: AbortSignal,
	): Promise<CommsToolResult> {
		const outcome = await this.cli.run(
			CommsPeersTool.NAME, CommsArgv.peers(params.node), { signal });
		return this.output.result(outcome, {});
	}
}
