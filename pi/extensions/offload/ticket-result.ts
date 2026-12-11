/** pi-daemon — one completed ticket and its output as agent-facing text. */

import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	truncateTail,
} from "@earendil-works/pi-coding-agent";

import type { ReportedTicket } from "./ticket-record.ts";

export class TicketResult {
	/** Formats one completed ticket + its output as agent-facing text. */
	static format(ticket: ReportedTicket, output: string): string {
		const cost = ticket.cost?.total ?? ticket.usage?.cost?.total;
		const costStr = typeof cost === "number" && cost > 0 ? ` · $${cost.toFixed(4)}` : "";
		const tokens = ticket.totalTokens ?? ticket.usage?.totalTokens;
		const tokStr = typeof tokens === "number" && tokens > 0 ? ` · ${tokens} tok` : "";
		const header = [
			`ticket ${ticket.id} ${ticket.status}`,
			ticket.exit !== null ? `exit ${ticket.exit}` : null,
			ticket.error ? `(${ticket.error})` : null,
		]
			.filter(Boolean)
			.join(" ") + costStr + tokStr;
		if (!output) return header;
		const truncation = truncateTail(output, {
			maxLines: DEFAULT_MAX_LINES,
			maxBytes: DEFAULT_MAX_BYTES,
		});
		let text = truncation.content || "(no output)";
		if (truncation.truncated) {
			text += `\n[Output truncated: ${truncation.outputLines} of ${truncation.totalLines} lines kept]`;
		}
		return `${header}\n${text}`;
	}
}
