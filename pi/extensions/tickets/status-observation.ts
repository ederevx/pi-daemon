/** pi-daemon — every awaited ticket's status, one round at a time. */

import type { FeedTicket } from "./ticket-state.ts";
import type { WaitBound } from "./wait-bound.ts";
import { WaitCancelled } from "./wait-cancelled.ts";

export interface StatusSource {
	list(session?: string, signal?: AbortSignal): Promise<FeedTicket[]>;
	wait(id: string, timeoutSeconds: number, signal?: AbortSignal): Promise<FeedTicket>;
}

export class StatusObservation {
	private previous: Map<string, FeedTicket> | null = null;

	constructor(
		private readonly source: StatusSource,
		private readonly ids: readonly string[],
		private readonly bound: WaitBound,
	) {}

	/** This round's records. A stop past the first complete observation
	 *  falls back to it; status must never be fabricated. */
	async next(): Promise<Map<string, FeedTicket>> {
		try {
			const records = await this.observe();
			this.previous = records;
			return records;
		} catch (error) {
			if (!(error instanceof WaitCancelled) || !this.previous) throw error;
			return this.previous;
		}
	}

	/** One list for every status, with a non-blocking probe only for
	 *  an id the list no longer carries, so the probe's error surfaces.
	 *  A stop before any request cancels it: status is never fetched
	 *  past the bound. */
	private async observe(): Promise<Map<string, FeedTicket>> {
		if (this.bound.stopped()) throw new WaitCancelled();
		const listed = new Map<string, FeedTicket>();
		for (const ticket of await this.source.list(undefined, this.bound.signal)) {
			listed.set(ticket.id, ticket);
		}
		const records = new Map<string, FeedTicket>();
		for (const id of this.ids) {
			if (!listed.has(id) && this.bound.stopped()) throw new WaitCancelled();
			records.set(id, listed.get(id)
				?? await this.source.wait(id, 0, this.bound.signal));
		}
		return records;
	}
}
