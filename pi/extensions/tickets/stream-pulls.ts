/** pi-daemon — the output streams one wait pulls. A failed pull is
 *  cosmetic: the final result always comes from `outputAll`. */

import { TicketStream, type OutputSource } from "./ticket-stream.ts";
import type { WaitBound } from "./wait-bound.ts";

export class StreamPulls {
	private static readonly PULL_CHUNKS = 16;

	readonly streams = new Map<string, TicketStream>();

	constructor(private readonly source: OutputSource) {}

	/** Pulls every id's new output at once, within its chunk budget. */
	async pull(ids: readonly string[], bound: WaitBound): Promise<void> {
		await Promise.allSettled(ids.map((id) =>
			this.stream(id).pull(this.source, StreamPulls.PULL_CHUNKS,
				() => bound.stopped(), bound.signal)));
	}

	private stream(id: string): TicketStream {
		let stream = this.streams.get(id);
		if (!stream) {
			stream = new TicketStream(id);
			this.streams.set(id, stream);
		}
		return stream;
	}
}
