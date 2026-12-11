/** pi-daemon — which daemon tickets the dock shows, and which is
 *  selected: this session's first, then the other sessions behind the
 *  collapsible global section, each newest first. */

import type { Ticket } from "./ticket-record.ts";

export class DockRows {
	private session: Ticket[] = [];
	private others: Ticket[] = [];
	private shown: Ticket[] = [];
	private index = 0;
	private open = false;
	private failure: string | null = null;

	constructor(private readonly sessionKey: string) {}

	get visible(): readonly Ticket[] { return this.shown; }
	get selected(): number { return this.index; }
	get current(): Ticket { return this.shown[this.index]; }
	get sessionCount(): number { return this.session.length; }
	get othersCount(): number { return this.others.length; }
	get othersOpen(): boolean { return this.open; }
	get error(): string | null { return this.failure; }

	load(tickets: readonly Ticket[]): void {
		const mine = (ticket: Ticket): boolean =>
			ticket.session === this.sessionKey;
		this.session = DockRows.newest(tickets.filter(mine));
		this.others = DockRows.newest(tickets.filter((ticket) => !mine(ticket)));
		this.rebuild();
		this.failure = null;
	}

	fail(reason: string): void {
		this.session = [];
		this.others = [];
		this.rebuild();
		this.failure = reason;
	}

	toggleOthers(): void {
		this.open = !this.open;
		this.rebuild();
	}

	move(step: 1 | -1): void {
		this.index = (this.index + step + this.shown.length) % this.shown.length;
	}

	select(index: number): void {
		this.index = index;
	}

	/** Rebuilds the flat visible list and keeps the selection inside it. */
	private rebuild(): void {
		this.shown = [...this.session, ...(this.open ? this.others : [])];
		this.index = Math.min(this.index, Math.max(0, this.shown.length - 1));
	}

	private static newest(tickets: Ticket[]): Ticket[] {
		return tickets.sort((a, b) =>
			(b.started ?? b.created) - (a.started ?? a.created));
	}
}
