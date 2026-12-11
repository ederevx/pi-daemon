/** pi-daemon — what a ticket's state means, apart from how any surface
 *  words it: the feed header and the view's band keep their own text. */

export type TicketState = "running" | "done" | "failed" | "cancelled" | "lost";

export type OutcomeRole = "error" | "warning" | "success" | "dim";

/** The ticket fields the feed reads; offload.ts's Ticket satisfies this
 *  structurally, so the feed never imports it. */
export interface FeedTicket {
	id: string;
	command: string;
	status: TicketState;
	exit: number | null;
	error: string | null;
	started: number;
}

export class TicketOutcome {
	static isRunning(state: TicketState): boolean {
		return state === "running";
	}

	/** Error for a nonzero exit or a failure, warning for cancelled or
	 *  lost, success for a clean finish, and dim while running. */
	static color(state: TicketState, exit: number | null): OutcomeRole {
		if (state === "failed" || (exit !== null && exit !== 0)) return "error";
		if (state === "cancelled" || state === "lost") return "warning";
		if (state === "done") return "success";
		return "dim";
	}
}
