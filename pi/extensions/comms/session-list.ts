/**
 * pi-daemon — the `comms_sessions` tool.
 *
 * Lists what a node hosts and which conversations `/resume` would offer
 * there, resolving a relative directory against the caller before it is
 * sent.
 */

import type {
	ExtensionAPI,
	ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import type { CommsCli } from "./client.ts";
import { CommsArgv } from "./argv.ts";
import { CommsDir } from "./dir.ts";
import type { CommsSessionsParams } from "./protocol.ts";
import {
	CommsToolOutput,
	type CommsToolResult,
} from "./tool-output.ts";

export class CommsSessionListTool {
	static readonly NAME = "comms_sessions";

	private readonly output = CommsToolOutput.session();

	constructor(private readonly cli: CommsCli) {}

	register(pi: ExtensionAPI): void {
		pi.registerTool({
			name: CommsSessionListTool.NAME,
			label: "comms sessions",
			description:
				"List what a node can be reached for, over agent-comms: the " +
				"sessions it hosts (`view: live`, with `all` the records whose " +
				"run ended and can still be revived), or the conversations " +
				"`/resume` offers there (`view: conversations`, optionally " +
				"narrowed by `dir`). `node` asks another peer; without it the " +
				"answer is this node's own.",
			parameters: Type.Object({
				view: Type.Optional(Type.Union(
					[Type.Literal("live"), Type.Literal("conversations")],
					{ description: "What to list; live by default." },
				)),
				all: Type.Optional(Type.Boolean({
					description: "For live: include records whose run ended.",
				})),
				dir: Type.Optional(Type.String({
					description: "For conversations: only this directory.",
				})),
				limit: Type.Optional(Type.Integer({
					minimum: 1,
					description: "For conversations: at most this many.",
				})),
				after: Type.Optional(Type.String({
					description: "For conversations: continue after this cursor.",
				})),
				node: Type.Optional(Type.String({
					description: "Ask this peer instead of this node.",
				})),
			}),
			annotations: { readOnlyHint: true, openWorldHint: true },
			execute: async (_id, params, signal, _update, ctx) =>
				this.sessions(params as CommsSessionsParams, signal, ctx),
		});
	}

	private async sessions(
		params: CommsSessionsParams,
		signal: AbortSignal | undefined,
		ctx: ExtensionToolContext | undefined,
	): Promise<CommsToolResult> {
		// A relative directory is the caller's, resolved before it is sent.
		const dir = params.dir ? CommsDir.local(params.dir, params.node, ctx)
			: params.dir;
		const outcome = await this.cli.run(
			CommsSessionListTool.NAME,
			CommsArgv.sessions({ ...params, dir }),
			{ signal });
		return this.output.result(outcome);
	}
}
