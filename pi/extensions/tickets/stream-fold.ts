/** pi-daemon — which streams a surface shows, and the one line the rest
 *  collapse onto. */

import type { TicketState } from "./ticket-state.ts";

export class StreamFold {
	private static readonly MAX_STREAMS = 8;

	static shown<T>(items: readonly T[]): T[] {
		return items.slice(0, StreamFold.MAX_STREAMS);
	}

	/** The line naming the folded streams; null when every one shows. */
	static summary(
		streams: readonly { id: string; state: TicketState }[],
	): string | null {
		const extra = streams.slice(StreamFold.MAX_STREAMS)
			.map((stream) => `${stream.id}(${stream.state})`);
		return extra.length === 0 ? null
			: `+${extra.length} more: ${extra.join(", ")}`;
	}
}
