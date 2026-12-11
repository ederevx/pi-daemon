/**
 * pi-daemon — the resolver's completed result.
 *
 * One responsibility: format one terminal ticket and its output as the
 * resolver's tool result, including the exact bounded-output footer and the
 * failure note.
 */

import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	truncateTail,
} from "@earendil-works/pi-coding-agent";

import type { Ticket } from "../offload/ticket-record.ts";
import { CompletionMetadata, type ToolCompletion } from "./protocol.ts";

/** The tool result the resolver returns. */
export interface CompletionResult {
	content: Array<{ type: "text"; text: string }>;
	details: { ticket: Ticket; toolCompletion: ToolCompletion };
	isError?: boolean;
}

export class ToolCompletionResult {
	/** Report one terminal operation's output and its own status. */
	static format(ticket: Ticket, output: string): CompletionResult {
		const failed = ticket.status !== "done" || (ticket.exit ?? 0) !== 0;
		const body = ToolCompletionResult.bounded(output);
		const note = failed ? ToolCompletionResult.failureNote(ticket) : "";
		return {
			content: [{ type: "text", text: `${body}${note}` }],
			details: { ticket, toolCompletion: CompletionMetadata.final() },
			isError: failed ? true : undefined,
		};
	}

	/** Bound the output exactly as the daemon's own result view does. */
	private static bounded(output: string): string {
		const truncation = truncateTail(output, {
			maxLines: DEFAULT_MAX_LINES,
			maxBytes: DEFAULT_MAX_BYTES,
		});
		let text = truncation.content || "(no output)";
		if (truncation.truncated) {
			text += `\n[Output truncated: ${truncation.outputLines} of ` +
				`${truncation.totalLines} lines kept]`;
		}
		return text;
	}

	/** One line naming why the operation did not succeed cleanly. */
	private static failureNote(ticket: Ticket): string {
		const parts = [ticket.status];
		if (ticket.exit !== null) parts.push(`exit ${ticket.exit}`);
		if (ticket.error) parts.push(ticket.error);
		return `\n[${parts.join(" ")}]`;
	}
}
