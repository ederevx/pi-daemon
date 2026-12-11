/** pi-daemon — one daemon ticket record, as the daemon stores and
 *  returns it. */

import type { FeedTicket } from "../tickets/ticket-state.ts";

export interface TicketCost {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	total?: number;
}

export interface TicketUsage {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	totalTokens?: number;
	cost?: TicketCost;
}

export interface Ticket extends FeedTicket {
	session: string;
	cwd: string;
	kind?: "shell";
	created: number;
	finished: number | null;
	term: number | null;
	truncated: boolean;
	timeout?: number | null;
	usage?: TicketUsage;
	cost?: TicketCost;
	input?: number;
	cacheRead?: number;
	cacheWrite?: number;
	totalTokens?: number;
	final_message?: string;
	output?: string;
}

/** The fields a reported result reads; a wait's FeedTicket satisfies it. */
export type ReportedTicket =
	FeedTicket & Pick<Ticket, "cost" | "usage" | "totalTokens">;
