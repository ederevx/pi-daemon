/**
 * pi-daemon — the `comms_reach` tool.
 *
 * Opens one conversation there, inspects one, or ends one hosted session,
 * keeping the action and its target beside the answer in the details.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import type { CommsCli } from "./client.ts";
import { CommsArgv } from "./argv.ts";
import type { CommsReachParams } from "./protocol.ts";
import {
	CommsToolOutput,
	type CommsToolResult,
} from "./tool-output.ts";

export class CommsSessionReachTool {
	static readonly NAME = "comms_reach";
	/** The CLI's line for a name the node holds no record of. */
	private static readonly NO_SESSION = /^pi-comms: no-session \[code /m;

	private readonly output = CommsToolOutput.session();

	constructor(private readonly cli: CommsCli) {}

	register(pi: ExtensionAPI): void {
		pi.registerTool({
			name: CommsSessionReachTool.NAME,
			label: "comms reach",
			description:
				"Reach one conversation over agent-comms, as `/resume` would: " +
				"`action: open` names it by `name` (a hosted session), `file` " +
				"(a conversation file on that node) or `sessionId`, and answers " +
				"whether it is now live or was hosted there for its directory. " +
				"`action: stop` ends one hosted session by `name`. `node` " +
				"reaches a peer; without it this node answers.",
			parameters: Type.Object({
				action: Type.Optional(Type.Union(
					[Type.Literal("open"), Type.Literal("inspect"), Type.Literal("stop")],
					{ description: "Inspect, open (default) or stop one." },
				)),
				name: Type.Optional(Type.String({
					description: "A hosted session's name.",
				})),
				file: Type.Optional(Type.String({
					description: "A conversation file on that node.",
				})),
				sessionId: Type.Optional(Type.String({
					description: "A conversation's id, as /resume shows it.",
				})),
				dir: Type.Optional(Type.String({
					description: "The directory to host it in.",
				})),
				node: Type.Optional(Type.String({
					description: "Reach this peer instead of this node.",
				})),
			}),
			annotations: { readOnlyHint: false, openWorldHint: true },
			execute: async (_id, params, signal) =>
				this.reach(params as CommsReachParams, signal),
		});
	}

	private async reach(
		params: CommsReachParams,
		signal: AbortSignal | undefined,
	): Promise<CommsToolResult> {
		const action = params.action ?? "open";
		const named = [params.name, params.file, params.sessionId]
			.filter((value) => value !== undefined && value !== "");
		if (action === "stop") {
			if (!params.name) {
				return CommsToolOutput.refusal(
					"comms_reach action stop takes the hosted session's name.");
			}
		} else if (action === "inspect") {
			if (!params.name) {
				return CommsToolOutput.refusal(
					"comms_reach action inspect takes the hosted session's name.");
			}
		} else if (named.length !== 1) {
			return CommsToolOutput.refusal(
				"comms_reach takes exactly one of name, file or sessionId.");
		}
		const outcome = await this.cli.run(
			CommsSessionReachTool.NAME,
			CommsArgv.reach({ ...params, action }),
			{ signal });
		const result = this.output.result(outcome);
		// The action and its target, kept beside the answer: a caller that
		// records reach outcomes can match them without reading the text.
		return {
			...result,
			details: {
				...result.details,
				reach: { action, ...(params.name ? { name: params.name } : {}),
					...(params.node ? { node: params.node } : {}),
					...(CommsSessionReachTool.NO_SESSION.test(outcome.stderr)
						? { error: "no-session" } : {}) },
			},
		};
	}
}
