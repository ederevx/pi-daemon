/**
 * pi-daemon — what this branch already recorded as agent-comms traffic.
 *
 * Every read of the traffic log goes through here: the received ids, the
 * request ids already sent, one received entry by message id, and the
 * request id a recorded acknowledgement reply was sent under.
 */

import { ACK_KIND } from "./ack-protocol.ts";
import {
	CommsBranch,
	type BranchContext,
	type BranchEntry,
} from "./branch.ts";

/** The entry type mail traffic is recorded under. */
export const COMMS_LOG = "pi-agent-comms-log";

export class CommsBranchLog {
	constructor(private readonly entries: BranchEntry[] | undefined) {}

	/** The log's view of one branch; a host that throws, throws. */
	static of(ctx?: BranchContext): CommsBranchLog {
		return new CommsBranchLog(CommsBranch.entries(ctx));
	}

	/** The received entries whole, in branch order. */
	received(): BranchEntry[] {
		return this.data().filter((data) => data.direction !== "sent");
	}

	/** The message ids this branch already recorded as received. */
	receivedIds(): string[] {
		return this.received()
			.map((data) => data.messageId)
			.filter((id): id is string => typeof id === "string");
	}

	/** The request ids this branch already recorded as sent. */
	sentRequestIds(): Set<string> {
		return new Set(this.data()
			.filter((data) => data.direction === "sent"
				&& typeof data.requestId === "string")
			.map((data) => data.requestId as string));
	}

	/** The request id one delivered message's acknowledgement reply was
	 *  sent under, when this branch already recorded that reply. */
	replyRequestIdFor(messageId: string): string | undefined {
		for (const data of this.data()) {
			if (data.direction !== "sent" || data.kind !== ACK_KIND) continue;
			const payload = data.payload as Record<string, unknown> | undefined;
			if (payload?.messageId !== messageId) continue;
			if (typeof data.requestId === "string" && data.requestId) {
				return data.requestId;
			}
		}
		return undefined;
	}

	private data(): BranchEntry[] {
		return CommsBranch.data(this.entries, COMMS_LOG);
	}
}
