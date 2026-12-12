/**
 * pi-daemon — the `comms_ack` tool.
 *
 * With the acknowledgement ledger wired in, one turn answers every id's
 * sender and records the service acknowledgement; without it, the raw CLI
 * ack. The report is rendered here because it names what completed and what
 * remains owed.
 */

import type {
	ExtensionAPI,
	ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { ToolGateEscapes } from "../guards/tool-gate-escapes.ts";
import type { CommsCli } from "./client.ts";
import { CommsArgv } from "./argv.ts";
import { CommsExit } from "./exit.ts";
import type { CommsAckParams } from "./protocol.ts";
import {
	CommsToolOutput,
	type CommsToolResult,
} from "./tool-output.ts";
import type { CommsToolOptions } from "./tools.ts";

export class CommsAckTool {
	static readonly NAME = "comms_ack";

	private readonly output = CommsToolOutput.mail();

	constructor(
		private readonly cli: CommsCli,
		private readonly options: CommsToolOptions,
	) {}

	register(pi: ExtensionAPI): void {
		pi.registerTool({
			name: CommsAckTool.NAME,
			label: "comms ack",
			description:
				"Acknowledge delivered agent-comms messages by message id. Each " +
				"id is first answered with one acknowledgement reply to its " +
				"sender, sent best-effort: a reply that cannot be delivered is " +
				"reported, but does not hold the gate. The acknowledgement gate " +
				"opens once the service acknowledgement of every delivered id is " +
				"recorded, or once the mailbox that kept an id no longer holds it " +
				"and this session's own record proves it received the mail there " +
				"— a lapsed acknowledgement, reported separately.",
			parameters: Type.Object({
				messageIds: Type.Array(Type.String(), {
					minItems: 1,
					description: "The message ids to acknowledge.",
				}),
				node: Type.Optional(Type.String({
					description: "Acknowledge mail in the mailbox kept for this agent there.",
				})),
			}),
			annotations: {
				readOnlyHint: false,
				openWorldHint: false,
				[ToolGateEscapes.KEY]: {
					version: ToolGateEscapes.VERSION,
					admits: [CommsAckTool.NAME],
				},
			},
			execute: async (
				_toolCallId, params: CommsAckParams, signal, _update, ctx,
			) => this.ack(params, signal, ctx),
		});
	}

	private async ack(
		params: CommsAckParams,
		signal: AbortSignal | undefined,
		ctx: ExtensionToolContext | undefined,
	): Promise<CommsToolResult> {
		const acks = this.options.acks;
		if (acks) {
			this.options.delivery?.clearLatch();
			const report = await acks.acknowledge(
				params.messageIds, { node: params.node }, signal, ctx);
			const settled = report.acknowledged.length
				+ report.alreadyAcknowledged.length
				+ report.lapsed.length
				+ report.released.length > 0;
			const text = CommsAckTool.report(report);
			return {
				content: [{ type: "text", text }],
				structuredContent: report,
				details: { report },
				isError: !settled,
			};
		}
		const outcome = await this.cli.run(
			CommsAckTool.NAME, CommsArgv.ack(params), { signal });
		return this.output.result(outcome, {},
			outcome.exitCode === CommsExit.OK);
	}

	/** The acknowledgement report as model text: what completed, what
	 *  remains owed, and the exact retry when something does. */
	private static report(report: {
		acknowledged: string[];
		alreadyAcknowledged: string[];
		lapsed: string[];
		released: string[];
		unknown: string[];
		replyFailed: string[];
		serviceAckFailed: string[];
	}): string {
		const lines: string[] = [];
		if (report.acknowledged.length) {
			lines.push(`Acknowledged: ${report.acknowledged.join(", ")}`);
		}
		if (report.alreadyAcknowledged.length) {
			lines.push(`Already acknowledged: ` +
				report.alreadyAcknowledged.join(", "));
		}
		if (report.lapsed.length) {
			lines.push(`Acknowledged locally; the mailbox no longer ` +
				`recognizes: ${report.lapsed.join(", ")}`);
		}
		if (report.released.length) {
			lines.push(`Operator-released; no service acknowledgement ` +
				`recorded locally: ${report.released.join(", ")}`);
		}
		if (report.unknown.length) {
			lines.push(
				"These ids were not delivered to this session and cannot " +
				"be acknowledged here: " + report.unknown.join(", "));
		}
		if (report.replyFailed.length) {
			lines.push(`The acknowledgement reply was not accepted for: ` +
				`${report.replyFailed.join(", ")}; it does not hold the gate, ` +
				"and a later comms_ack retries it with the same request id.");
		}
		if (report.serviceAckFailed.length) {
			lines.push(`Service acknowledgement not recorded for: ` +
				`${report.serviceAckFailed.join(", ")}; the tools stay ` +
				"blocked for these until comms_ack records them.");
		}
		return lines.join("\n");
	}
}
