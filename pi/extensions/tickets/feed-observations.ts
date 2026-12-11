/** pi-daemon — what the wait last observed: each ticket's record, the
 *  streams being pulled, and how long the wait has run. */

import type { FeedTicket, TicketState } from "./ticket-state.ts";
import type { TicketStream } from "./ticket-stream.ts";

/** One stream as the TUI renderer draws it. */
export interface StreamDetail {
	id: string;
	command: string;
	state: TicketState;
	exit: number | null;
	runtimeSeconds: number;
	waitSeconds: number;
	tail: string;
	behind: boolean;
}

export class FeedObservations {
	private readonly tickets = new Map<string, FeedTicket>();
	private streams = new Map<string, TicketStream>();
	private waited = 0;

	get waitSeconds(): number {
		return this.waited;
	}

	update(
		tickets: readonly FeedTicket[],
		streams: ReadonlyMap<string, TicketStream>,
		waitSeconds: number,
	): void {
		for (const ticket of tickets) this.tickets.set(ticket.id, ticket);
		this.streams = new Map(streams);
		this.waited = waitSeconds;
	}

	ticket(id: string): FeedTicket | undefined {
		return this.tickets.get(id);
	}

	tail(id: string): string {
		return this.streams.get(id)?.tail() ?? "";
	}

	/** One ticket as the view draws it; an unobserved one reads as
	 *  running for as long as the wait has. `now` is epoch seconds. */
	detail(id: string, now: number): StreamDetail {
		const ticket = this.tickets.get(id);
		return {
			id,
			command: ticket?.command ?? "",
			state: ticket?.status ?? "running",
			exit: ticket?.exit ?? null,
			runtimeSeconds: ticket
				? Math.max(0, now - ticket.started)
				: this.waited,
			waitSeconds: this.waited,
			tail: this.tail(id),
			behind: this.streams.get(id)?.behind ?? false,
		};
	}
}
