/** pi-daemon — one daemon-ticket completion as pi renders it: pi's
 *  custom-message background, collapsed by default to a single line
 *  colored by the ticket's outcome, and showing the delivered result
 *  once the user expands it (ctrl+o). The replayed key hint comes from
 *  pi, so a remapped expand key still reads correctly. */

import { keyHint } from "@earendil-works/pi-coding-agent";
import { Box, Text, type Component } from "@earendil-works/pi-tui";

import { TicketOutcome } from "../tickets/ticket-state.ts";
import type { Ticket } from "./ticket-record.ts";

export class TicketNotification {
	constructor(
		private readonly ticket: Ticket,
		private readonly content: string,
		private readonly theme: {
			fg: (role: string, text: string) => string;
			bg: (role: string, text: string) => string;
			bold: (text: string) => string;
		},
	) {}

	/** The one-line summary: label, ticket, outcome-colored status and
	 *  exit code, finish time, and the expand/collapse hint. */
	private headline(expanded: boolean): string {
		const t = this.ticket;
		const when = new Date((t.finished ?? t.created) * 1000)
			.toLocaleTimeString("en-GB");
		const outcome = t.exit !== null
			? `${t.status} (exit ${t.exit})`
			: t.status;
		const hint = keyHint("app.tools.expand",
			expanded ? "to collapse" : "to expand");
		return [
			this.theme.fg("customMessageLabel", this.theme.bold("[daemon-task]")),
			this.theme.fg("accent", t.id),
			this.theme.fg("muted", "-"),
			this.theme.fg(TicketOutcome.color(t.status, t.exit), outcome),
			this.theme.fg("dim", when),
			`${this.theme.fg("muted", "(")}${hint}${this.theme.fg("muted", ")")}`,
		].join(" ");
	}

	/** The card body: the headline, then the full result the agent
	 *  received once expanded. The host owns transcript spacing. */
	component(expanded: boolean, outputPad: number): Component {
		const box = new Box(outputPad, 1, (text) =>
			this.theme.bg("customMessageBg", text));
		box.addChild(new Text(this.headline(expanded), 0, 0));
		if (expanded) {
			box.addChild(new Text(this.theme.fg("dim", `\n${this.content}`), 0, 0));
		}
		return box;
	}
}
