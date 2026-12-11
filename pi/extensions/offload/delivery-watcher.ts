/** pi-daemon — one armed delivery: poll a ticket to completion, then
 *  steer its full output in as one message. */

import { TicketOutcome } from "../tickets/ticket-state.ts";
import { TicketClient } from "./ticket-client.ts";
import type { Ticket } from "./ticket-record.ts";

export interface DeliveryHooks {
	consumed(): boolean;
	deliver(ticket: Ticket, output: string): void;
	/** The watch is over; called before it yields again. */
	settled(): void;
}

export class DeliveryWatcher {
	private stopped = false;

	constructor(
		private readonly id: string,
		private readonly client: Pick<TicketClient, "wait" | "outputAll">,
		private readonly hooks: DeliveryHooks,
	) {}

	stop(): void {
		this.stopped = true;
	}

	async run(): Promise<void> {
		try {
			let ticket = await this.client.wait(
				this.id, TicketClient.WAIT_CHUNK_SECONDS);
			while (TicketOutcome.isRunning(ticket.status) && !this.stopped) {
				ticket = await this.client.wait(
					this.id, TicketClient.WAIT_CHUNK_SECONDS);
			}
			if (this.stopped || this.hooks.consumed()) return;
			const output = await this.client.outputAll(this.id);
			if (this.hooks.consumed()) return;
			this.hooks.deliver(ticket, output);
		} catch {
			// Daemon went away mid-watch: nothing to deliver. The
			// persisted result is still there for an explicit fetch.
		} finally {
			this.hooks.settled();
		}
	}
}
