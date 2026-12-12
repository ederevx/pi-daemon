/**
 * pi-daemon — the messages the receiver steers into the session.
 *
 * One custom type carries the mail it delivered, the gap it resumed from,
 * and the reason it stopped, so every one of them reads as the same kind
 * of event in the transcript.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { CommsOutcome } from "./client.ts";
import { CommsExit } from "./exit.ts";
import { CommsMailText } from "./mail-text.ts";
import type { CommsEnvelope } from "./protocol.ts";

export const COMMS_DELIVERY = "pi-agent-comms";

export class CommsNotices {
	constructor(private readonly pi: ExtensionAPI) {}

	/** The steered message the model reads: the report itself, with the
	 *  exact acknowledgement it owes before anything else. */
	steer(envelope: CommsEnvelope): void {
		this.pi.sendMessage({
			customType: COMMS_DELIVERY,
			content: [
				`agent-comms message from ${CommsMailText.address(envelope.from)} ` +
					`(kind ${envelope.kind}, message ${envelope.messageId}):`,
				typeof envelope.payload === "string"
					? envelope.payload
					: JSON.stringify(envelope.payload, null, 2),
				"",
				"You must acknowledge this message before doing anything " +
				"else — every other tool stays blocked until then:",
				`comms_ack { messageIds: ["${envelope.messageId}"] }`,
			].join("\n"),
			display: true,
			details: {
				messageId: envelope.messageId,
				mailbox: envelope.to,
			},
		}, { triggerTurn: true, deliverAs: "steer" });
	}

	/** The receive history this session tracked is gone; resume from the
	 *  oldest surviving sequence and say so once. */
	gap(oldest: number): void {
		this.pi.sendMessage({
			customType: COMMS_DELIVERY,
			content:
				"agent-comms: the receive history this session tracked is " +
				`no longer retained; resuming from sequence ${oldest}.`,
			display: true,
		});
	}

	/** One report when the receiver stops for good: the reason, and what
	 *  to do about it. */
	stopped(outcome: CommsOutcome): void {
		const reason = outcome.missingBinary
			? `pi-comms not found at ${outcome.missingBinary}`
			: `pi-comms wait failed: exit ${outcome.exitCode} ` +
				`(${CommsExit.label(outcome.exitCode)})` +
				(outcome.stderr.trim()
					? ` — ${outcome.stderr.trim().split("\n")[0]}`
					: "");
		this.pi.sendMessage({
			customType: COMMS_DELIVERY,
			content:
				"agent-comms reception stopped: " + reason +
				". Incoming mail is no longer received while the agent works; " +
				"`/comms-release` opens the acknowledgement gate for what " +
				"arrived, and comms_send reports the same reason. Restart or " +
				"reload the session to receive again.",
			display: true,
		});
	}
}
