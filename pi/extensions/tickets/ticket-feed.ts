/**
 * pi-daemon — the bounded multi-ticket snapshot for the live tool view.
 *
 * Owns the ordered sections one wait is streaming: each ticket's latest
 * state plus its retained output tail. `deliverIfChanged` builds the
 * bounded snapshot text and the per-stream detail the TUI renderer
 * draws, and hands both to the tool's update callback only when the
 * text changed. The snapshot is capped at 16 KiB by dropping the oldest
 * line from the longest section, never below a section's header, so no
 * stream is pushed out of view; at most eight streams are rendered and
 * the rest collapse onto one `+N more:` line.
 */

import { FeedDelivery, type FeedFrame } from "./feed-delivery.ts";
import { FeedObservations } from "./feed-observations.ts";
import { FeedSection } from "./feed-section.ts";
import { FeedSnapshot } from "./feed-snapshot.ts";
import { StreamFold } from "./stream-fold.ts";
import type { FeedTicket } from "./ticket-state.ts";
import type { TicketStream } from "./ticket-stream.ts";

export type { FeedFrame } from "./feed-delivery.ts";
export type { StreamDetail } from "./feed-observations.ts";
export type { FeedTicket, TicketState } from "./ticket-state.ts";

export class TicketFeed {
	private readonly order: string[];
	private readonly observed = new FeedObservations();
	private readonly delivery: FeedDelivery;

	constructor(
		ids: readonly string[],
		deliver: (frame: FeedFrame) => void,
	) {
		this.order = [...ids];
		this.delivery = new FeedDelivery(deliver);
	}

	/** Records the tick's statuses and the streams the wait is pulling. */
	update(
		tickets: readonly FeedTicket[],
		streams: ReadonlyMap<string, TicketStream>,
		waitSeconds: number,
	): void {
		this.observed.update(tickets, streams, waitSeconds);
	}

	/** Delivers the current frame when its text changed. */
	deliverIfChanged(): void {
		this.delivery.offer(() => this.frame());
	}

	/** The current bounded snapshot and its per-stream detail. */
	frame(): FeedFrame {
		const now = Date.now() / 1000;
		const streams = this.order.map((id) => this.observed.detail(id, now));
		return {
			text: FeedSnapshot.text(this.sections(), StreamFold.summary(streams)),
			streams,
		};
	}

	/** Stops delivering; the final tool result supersedes the feed. */
	close(): void {
		this.delivery.close();
	}

	/** The shown tickets observed so far, in the caller's order. */
	private sections(): FeedSection[] {
		const sections: FeedSection[] = [];
		for (const id of StreamFold.shown(this.order)) {
			const ticket = this.observed.ticket(id);
			if (!ticket) continue;
			sections.push(new FeedSection(
				ticket, this.observed.tail(id), this.observed.waitSeconds));
		}
		return sections;
	}
}
