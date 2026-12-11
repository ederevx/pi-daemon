/**
 * pi-daemon — the text one agent-comms entry shows.
 *
 * A payload is display text, its collapsed preview is one truncated line,
 * and a peer is named as `agent@node`; the TUI, the branch entry and the
 * steered message all read the same spellings from here.
 */

import { BoundedText } from "../shared/bounded-text.ts";
import type { CommsAddress } from "./protocol.ts";

export class CommsMailText {
	/** Whitespace collapsed to one line, for every preview and activity
	 *  line. */
	static oneLine(text: string): string {
		return text.replace(/\s+/g, " ").trim();
	}

	/** The payload as display text: a string as-is, any other value as
	 *  JSON, nothing when there is none. */
	static payload(payload: unknown): string {
		if (payload === undefined || payload === null) return "";
		return typeof payload === "string"
			? payload
			: JSON.stringify(payload);
	}

	/** One collapsed line, cut so its ellipsis stays inside `chars`. */
	static preview(payload: unknown, chars: number): string {
		return BoundedText.within(
			CommsMailText.oneLine(CommsMailText.payload(payload)),
			chars,
			"...",
		);
	}

	/** A peer as `agent@node`, the node left off when absent. */
	static address(address?: CommsAddress): string {
		if (!address?.agentId) return "?";
		return address.nodeId
			? `${address.agentId}@${address.nodeId}`
			: address.agentId;
	}

	/** The identifiers the expanded view names, as one line. */
	static identifiers(
		data?: { messageId?: string; from?: CommsAddress; to?: CommsAddress;
			requestId?: string; sequence?: number },
	): string {
		const parts: string[] = [];
		if (data?.messageId) parts.push(`message ${data.messageId}`);
		if (data?.requestId) parts.push(`request ${data.requestId}`);
		if (data?.sequence !== undefined) parts.push(`# ${data.sequence}`);
		if (data?.from) parts.push(`from ${CommsMailText.address(data.from)}`);
		if (data?.to) parts.push(`to ${CommsMailText.address(data.to)}`);
		return parts.join(", ");
	}
}
