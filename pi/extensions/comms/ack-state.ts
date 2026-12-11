/**
 * pi-daemon — the durable shape of one outstanding acknowledgement.
 *
 * The ledger writes it to the branch and reads it back after a reload;
 * the codec is the only place the record's fields and their defaults
 * live.
 */

import { randomUUID } from "node:crypto";

import type { CommsAddress } from "./protocol.ts";

/** The custom entry type acknowledgement progress is stored under. */
export const COMMS_ACK_STATE = "pi-agent-comms-ack-state";

/** One delivered message's outstanding acknowledgement. */
export interface PendingRecord {
	messageId: string;
	/** The mailbox the message arrived in, where its service ack runs. */
	toAgentId: string;
	toNodeId: string;
	/** The sender the reply goes to. */
	from: CommsAddress;
	kind: string;
	sequence: number;
	/** Generated before the reply and reused across retries. */
	replyRequestId: string;
	/** The reply was accepted by the service (or queued for it). */
	replySent?: boolean;
	/** A service or lapsed acknowledgement of the original was recorded. */
	acknowledged?: boolean;
	/** What settled it: a recorded service marker, a mailbox that no longer
	 *  holds what the branch received there, or the operator's release. */
	settlement?: "service" | "lapsed" | "released";
	/** Whether a released record's own snapshot was appended; in memory
	 *  only, and meaningful only while `settlement` is `released`. */
	releaseDurable?: boolean;
	/** The model was shown the message (steered or tool result). */
	presented?: boolean;
	/** Whether the durable append of this record itself succeeded. */
	durable?: boolean;
}

export class CommsAckState {
	static encode(record: PendingRecord): Record<string, unknown> {
		return {
			messageId: record.messageId,
			toAgentId: record.toAgentId,
			toNodeId: record.toNodeId,
			from: record.from,
			kind: record.kind,
			sequence: record.sequence,
			replyRequestId: record.replyRequestId,
			replySent: record.replySent ?? false,
			acknowledged: record.acknowledged ?? false,
			settlement: record.settlement,
			presented: record.presented ?? false,
		};
	}

	static decode(
		data: Record<string, unknown> | undefined,
	): PendingRecord | null {
		if (!data || typeof data.messageId !== "string" || !data.messageId) {
			return null;
		}
		return {
			messageId: data.messageId,
			toAgentId: typeof data.toAgentId === "string" ? data.toAgentId : "",
			toNodeId: typeof data.toNodeId === "string" ? data.toNodeId : "",
			from: (data.from as CommsAddress | undefined) ?? { agentId: "" },
			kind: typeof data.kind === "string" ? data.kind : "",
			sequence: typeof data.sequence === "number" ? data.sequence : 0,
			replyRequestId: typeof data.replyRequestId === "string"
				&& data.replyRequestId
				? data.replyRequestId
				: randomUUID(),
			replySent: data.replySent === true,
			acknowledged: data.acknowledged === true,
			settlement: data.settlement === "service"
				|| data.settlement === "lapsed"
				|| data.settlement === "released"
				? data.settlement
				: undefined,
			releaseDurable: data.settlement === "released",
			presented: data.presented === true,
			durable: true,
		};
	}
}
