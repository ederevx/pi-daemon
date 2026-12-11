/** pi-daemon — one ticket's section of the snapshot: its header and its
 *  clipped output lines. */

import { Utf8Tail } from "../shared/utf8-tail.ts";
import { TicketOutcome, type FeedTicket } from "./ticket-state.ts";

export class FeedSection {
	private static readonly MAX_LINE_BYTES = 400;

	private readonly header: string;
	private readonly lines: string[];

	constructor(ticket: FeedTicket, tail: string, waitSeconds: number) {
		this.header = FeedSection.heading(ticket, waitSeconds);
		this.lines = FeedSection.split(tail);
	}

	get lineCount(): number {
		return this.lines.length;
	}

	/** The section's size, one newline counted per line. */
	bytes(): number {
		return this.lines.reduce(
			(total, line) => total + FeedSection.lineBytes(line),
			FeedSection.lineBytes(this.header));
	}

	/** Drops the oldest output line, never the header; returns the bytes
	 *  freed. */
	dropOldest(): number {
		const line = this.lines.shift();
		return line === undefined ? 0 : FeedSection.lineBytes(line);
	}

	text(): string {
		return [this.header, ...this.lines].join("\n");
	}

	/** The legacy running wording keeps the single-ticket snapshot
	 *  byte-compatible with the old wait status line. */
	private static heading(ticket: FeedTicket, waitSeconds: number): string {
		if (TicketOutcome.isRunning(ticket.status)) {
			return `waiting for ticket ${ticket.id} ` +
				`(${Math.round(waitSeconds)}s elapsed)`;
		}
		const parts = [`ticket ${ticket.id} ${ticket.status}`];
		if (ticket.exit !== null) parts.push(`exit ${ticket.exit}`);
		if (ticket.error) parts.push(`(${ticket.error})`);
		return parts.join(" ");
	}

	/** An empty tail has no lines, and a trailing newline adds no blank. */
	private static split(tail: string): string[] {
		if (tail === "") return [];
		const lines = tail.split("\n").map((line) => FeedSection.clip(line));
		if (lines[lines.length - 1] === "") lines.pop();
		return lines;
	}

	/** Clip one over-long line to its newest MAX_LINE_BYTES bytes; the
	 *  ellipsis marking the cut is not counted in them. */
	private static clip(text: string): string {
		const tail = Utf8Tail.take(text, FeedSection.MAX_LINE_BYTES);
		return tail === text ? text : `\u2026${tail}`;
	}

	private static lineBytes(line: string): number {
		return Buffer.byteLength(line, "utf8") + 1;
	}
}
