/** pi-daemon — the watcher registry: arm one delivery per ticket until
 *  its result is consumed, and silence the ones an explicit call took. */

import { DeliveryWatcher } from "./delivery-watcher.ts";
import type { TicketClient } from "./ticket-client.ts";
import type { Ticket } from "./ticket-record.ts";

export class TicketWatchers {
	private readonly live = new Map<string, DeliveryWatcher>();
	/** Tickets whose result an explicit call already took. */
	private readonly consumed = new Set<string>();

	constructor(
		private readonly client: TicketClient,
		private readonly deliver: (
			command: string,
			ticket: Ticket,
			output: string,
		) => void,
	) {}

	/** Arms a background watcher; failures only lose the notification,
	 *  the daemon-side result stays fetchable. */
	arm(id: string, command: string): void {
		if (this.live.has(id)) return;
		const watcher = new DeliveryWatcher(id, this.client, {
			consumed: () => this.consumed.has(id),
			deliver: (ticket, output) => this.deliver(command, ticket, output),
			settled: () => { this.live.delete(id); },
		});
		this.live.set(id, watcher);
		void watcher.run();
	}

	consume(id: string): void {
		this.consumed.add(id);
	}

	/** Undoes a consume whose output fetch failed: drop the marker and
	 *  make sure a watcher delivers. arming dedups on a live watcher, so
	 *  an in-flight one just sees the cleared marker, while a finished
	 *  one is replaced and delivers the persisted result. */
	unconsume(id: string, command: string): void {
		this.consumed.delete(id);
		this.arm(id, command);
	}

	disarm(id: string): void {
		this.live.get(id)?.stop();
		this.live.delete(id);
	}

	/** session_shutdown: stop in-process watchers and drop the consumed
	 *  markers; the tickets keep running daemon-side and a later
	 *  session_start re-arms. The markers only exist to silence live
	 *  delivery watchers, so keeping them across a shutdown would let
	 *  the set grow without bound over a long-lived session. */
	disarmAll(): void {
		for (const watcher of this.live.values()) watcher.stop();
		this.live.clear();
		this.consumed.clear();
	}
}
