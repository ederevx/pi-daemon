/**
 * pi-daemon — the acknowledgement gate.
 *
 * No tool runs while an acknowledgement is owed, except the tools the
 * acknowledgement itself needs and a tool a live registration declares as
 * its escape. Fails closed: a state read that cannot be trusted blocks
 * rather than allows.
 */

import type {
	ExtensionAPI,
	ToolCallEvent,
	ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";

import { ToolGateEscapes } from "../guards/tool-gate-escapes.ts";
import type { CommsAckLedger } from "./ack-ledger.ts";

export class CommsAckGate {
	private static readonly FAIL_CLOSED =
		"agent-comms acknowledgement state could not be read; refusing to " +
		"run tools until it can be trusted.";

	private static readonly UNREADABLE =
		"The agent-comms acknowledgement branch could not be read, so an " +
		"obligation it holds cannot be named. Call comms_ack for any id the " +
		"turn names, or release the gate from the keyboard with " +
		"`/comms-release`.";

	constructor(
		private readonly ledger: CommsAckLedger,
		private readonly pi: ExtensionAPI,
	) {}

	register(pi: ExtensionAPI): void {
		pi.on("tool_call", (event: ToolCallEvent): ToolCallEventResult | undefined => {
			try {
				return this.decide(event);
			} catch {
				return {
					block: true,
					reason: CommsAckGate.FAIL_CLOSED,
				};
			}
		});
	}

	private decide(event: ToolCallEvent): ToolCallEventResult | undefined {
		const name = String(event.toolName ?? "");
		const admitted = name === "comms_ack" || name === "comms_replay"
			|| name === "pre_daemon" || ToolGateEscapes.admits(this.pi, name);
		if (!this.ledger.owing()) {
			return this.ledger.unreadable() && !admitted
				? { block: true, reason: CommsAckGate.UNREADABLE }
				: undefined;
		}
		if (admitted) return undefined;
		return {
			block: true,
			reason: CommsAckGate.denial(
				this.ledger.pending().map((record) => record.messageId)),
		};
	}

	static denial(ids: string[]): string {
		return "An agent-comms acknowledgement is outstanding — every tool " +
			`is blocked until the delivered message${ids.length === 1 ? " is" : "s are"} ` +
			"acknowledged. Call " +
			`comms_ack { messageIds: ["${ids.join('", "')}"] } first ` +
			`(owed: ${ids.join(", ")})`;
	}
}
