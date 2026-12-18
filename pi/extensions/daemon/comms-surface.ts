import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { CommsCli } from "../comms/client.ts";
import { CommsAcknowledgements } from "../comms/acknowledgements.ts";
import { CommsDelivery } from "../comms/delivery.ts";
import { deliveryFromSeconds } from "../comms/receiver.ts";
import { CommsSessionTools } from "../comms/session-tools.ts";
import { CommsMessageLog } from "../comms/message-log.ts";
import { CommsTools } from "../comms/tools.ts";
import { CommsWaitGuard } from "../comms/wait-guard.ts";
import { CommsPolicy } from "../settings/comms-policy.ts";
import type { RcBackground } from "./background.ts";
import { commandArgs } from "./command-args.ts";
import { ProcessRunner } from "./process-runner.ts";

/** Owns the agent-comms tools, receiver, gate and `/comms-release`. */
export class CommsSurface {
	constructor(
		private readonly pi: ExtensionAPI,
		private readonly app: RcBackground,
	) {}

	/** Install the comms surface when the settings enable it. */
	install(): void {
		// Comms waits belong to comms_session_wait whether or not the comms
		// tools are enabled: the shell never holds on agent-comms.
		new CommsWaitGuard().register(this.pi);
		const commsPolicy = new CommsPolicy().settings();
		if (commsPolicy.enabled) {
			const commsCli = new CommsCli(
				new ProcessRunner((file, args, options) =>
					this.pi.exec(file, args, options)),
			);
			const commsLog = new CommsMessageLog(this.pi, commsPolicy.previewChars);
			commsLog.registerRenderer(this.pi);
			// What a hosted session reports about the tool it runs, and the
			// cadence it samples it at, both come from the policy.
			this.app.configureActivity({
				previewChars: commsPolicy.previewChars,
				intervalMs: commsPolicy.waitUpdateSeconds * 1000,
				arguments: commsPolicy.activityArguments,
			});
			const commsAcks = new CommsAcknowledgements(commsCli, commsLog, this.pi);
			const commsDelivery = new CommsDelivery(
				commsCli, commsLog, this.pi, commsAcks,
				deliveryFromSeconds(commsPolicy));
			new CommsTools(commsCli, commsLog, { acks: commsAcks })
				.register(this.pi);
			new CommsSessionTools(commsCli, {
				setWaitState: (waiting, callId) => {
					void this.app.setWaiting(waiting, callId);
				},
				// setInterval measures its delay in milliseconds.
				waitUpdateMs: commsPolicy.waitUpdateSeconds * 1000,
				previewChars: commsPolicy.previewChars,
				waitLiveLines: commsPolicy.waitLiveLines,
				waitHistoryLines: commsPolicy.waitHistoryLines,
				subscribeProgress: (listener) =>
					commsDelivery.subscribeProgress(listener),
			}).register(this.pi);
			commsAcks.register(this.pi);
			// The ledger, the traffic log, and the receiver all rebuild from the
			// active branch, so every transition that changes it re-attaches them
			// together and a turn may not carry one branch's state into another.
			const attachComms = (ctx: ExtensionContext) => {
				commsLog.attach(ctx);
				commsAcks.attach(ctx);
				commsDelivery.attach(ctx);
			};
			this.pi.on("session_start", async (_event, ctx) => {
				attachComms(ctx);
				// The launch environment may name the mailbox only after the
				// first agent start resolved it; start is idempotent.
				commsDelivery.start();
			});
			this.pi.on("session_tree", async (_event, ctx) => {
				// A hold belongs to the branch it started on: its answer would
				// advance the cursor of the branch just landed on, skipping mail
				// that branch has not seen. Abort it and let the loop leave before
				// the landed branch's records are restored.
				await commsDelivery.stop();
				attachComms(ctx);
				commsDelivery.start();
			});
			this.pi.on("agent_start", async () => {
				commsDelivery.start();
			});
			this.pi.on("session_shutdown", async () => {
				await commsDelivery.stop();
			});

			// The operator's escape from the acknowledgement gate: a slash command
			// is not a tool call, so it runs while the gate blocks every tool. It
			// claims no service acknowledgement for the ids it releases.
			this.pi.registerCommand("comms-release", {
				description:
					"Release every outstanding agent-comms acknowledgement this " +
					"session owes, opening the acknowledgement gate",
				handler: async (args, ctx) => {
					if (commandArgs(args).trim()) {
						ctx.ui?.notify?.("Usage: /comms-release", "warning");
						return;
					}
					const report = commsAcks.release();
					if (!report.released.length) {
						ctx.ui?.notify?.(
							report.unreadable
								? "The agent-comms branch could not be read. The gate " +
									"was cleared, but its obligations could not be " +
									"enumerated or durably released; they may return " +
									"when the branch is readable."
								: "No agent-comms acknowledgements are owed.",
							report.unreadable ? "warning" : "info");
						return;
					}
					const lines = report.released.map((item) =>
						`${item.messageId}: reply ` +
						`${item.replySent ? "recorded" : "not recorded"}; ` +
						"service acknowledgement not recorded locally; release " +
						(item.durable ? "durable" : "NOT durable"));
					const durable = report.released.every((item) => item.durable);
					ctx.ui?.notify?.(
						`Released agent-comms obligations:\n${lines.join("\n")}` +
							(durable ? "" : "\nA release the branch refused opens " +
								"this session now but can re-arm after a reload."),
						durable ? "info" : "warning");
				},
			});
		}
	}
}
