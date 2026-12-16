/**
 * pi-daemon — the `comms_spawn` tool.
 *
 * Launches another agent on an explicit argv or one task inside a fresh
 * `pi`, resolving a local directory against the caller's cwd and a peer's
 * against that node's own path.
 */

import { randomUUID } from "node:crypto";
import type {
	ExtensionAPI,
	ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import type { CommsCli } from "./client.ts";
import { CommsArgv } from "./argv.ts";
import { CommsDir } from "./dir.ts";
import type { CommsSpawnParams } from "./protocol.ts";
import {
	CommsToolOutput,
	type CommsToolResult,
} from "./tool-output.ts";

export class CommsSpawnTool {
	static readonly NAME = "comms_spawn";

	private readonly output = CommsToolOutput.mail();

	constructor(private readonly cli: CommsCli) {}

	register(pi: ExtensionAPI): void {
		pi.registerTool({
			name: CommsSpawnTool.NAME,
			label: "comms spawn",
			description:
				"Launch another agent through the pi-daemon's comms launcher: " +
				"a directory and either the argv to run there or one `task` for " +
				"a fresh `pi`, under the agent id it binds and a required daemon " +
				"session name, and a caller-chosen request id so a lost answer " +
				"retries instead of launching twice. Use it to run the " +
				"parallel units of one large task in separate sessions, " +
				"coordinated by comms_send, comms_ack and comms_session_wait. It " +
				"is " +
				"the stand-in " +
				"for the in-session child-agent tool, and the more independent " +
				"one: a spawned session keeps its own conversation and can be " +
				"reached again after it answers.",
			parameters: Type.Object({
				agentId: Type.String({
					minLength: 1,
					description: "The identity the launched agent binds: the unit id when delegated.",
				}),
				name: Type.String({
					minLength: 1,
					description: "A short daemon session name for comms_sessions; pi's /resume title follows its first message.",
				}),
				requestId: Type.Optional(Type.String({
					description: "Reuse this id to retry one launch safely.",
				})),
				dir: Type.String({ description: "The working directory." }),
				argv: Type.Optional(Type.Array(Type.String(), {
					minItems: 1,
					description: "The command and its arguments.",
				})),
				task: Type.Optional(Type.String({
					description: "One task for a fresh pi conversation.",
				})),
				node: Type.Optional(Type.String({
					description: "Launch where that peer is; dir is then that " +
						"node's own path, taken verbatim.",
				})),
			}),
			annotations: { readOnlyHint: false, openWorldHint: false },
			execute: async (
				_toolCallId, params: CommsSpawnParams, signal, _onUpdate, ctx,
			) => this.spawn(params, signal, ctx),
		});
	}

	private async spawn(
		params: CommsSpawnParams,
		signal: AbortSignal | undefined,
		ctx: ExtensionToolContext | undefined,
	): Promise<CommsToolResult> {
		if (typeof params.agentId !== "string" || !params.agentId.trim()) {
			return CommsToolOutput.refusal(
				"comms_spawn binds the launched agent: pass the agent id the " +
				"unit was given.");
		}
		if (typeof params.name !== "string" || !params.name.trim()) {
			return CommsToolOutput.refusal(
				"comms_spawn names the session it launches: pass a short " +
				"title in name.");
		}
		// One task means one of them: an empty argv is not a command, so it
		// leaves `task` alone rather than reaching the CLI as a conflict.
		const argv = params.argv && params.argv.length > 0
			? params.argv
			: undefined;
		if ((params.task === undefined) === (argv === undefined)) {
			return CommsToolOutput.refusal(
				"comms_spawn takes exactly one of argv or task.");
		}
		const dir = CommsDir.local(params.dir, params.node, ctx);
		const requestId = params.requestId || randomUUID();
		const outcome = await this.cli.run(
			CommsSpawnTool.NAME,
			CommsArgv.spawn({ ...params, dir, requestId, argv }),
			{ signal });
		return this.output.result(outcome, { requestId });
	}
}
