/**
 * pi-daemon — one ticket's incremental output cursor.
 *
 * Owns a byte offset into a ticket's output log and the decoded tail the
 * stream keeps; the decoding itself belongs to OutputTail. The daemon
 * serves at most one chunk per read, so a pull is bounded by its chunk
 * budget; `behind` records that the budget stopped it with output still
 * unread.
 */

import { DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";

import { OutputTail } from "./output-tail.ts";

/** The narrow read surface a stream needs: one ticket's bytes since a
 *  byte offset. Deliberately not TicketClient, so streams never import
 *  offload.ts. */
export interface OutputSource {
	outputFrom(
		id: string,
		offset: number,
		signal?: AbortSignal,
	): Promise<{ data: Buffer; next: number }>;
}

export class TicketStream {
	private offset = 0;
	private readonly output: OutputTail;
	/** True while the last pull stopped at its chunk budget. */
	behind = false;

	constructor(
		readonly id: string,
		maxBytes = DEFAULT_MAX_BYTES,
	) {
		this.output = new OutputTail(maxBytes);
	}

	/** Reads up to maxChunks chunks of new output; returns whether any
	 *  bytes arrived. Callers bound the per-tick work with maxChunks;
	 *  shouldStop ends the pull early, leaving it marked behind. */
	async pull(
		source: OutputSource,
		maxChunks: number,
		shouldStop?: () => boolean,
		signal?: AbortSignal,
	): Promise<boolean> {
		let pulled = false;
		for (let i = 0; i < maxChunks; i++) {
			if (shouldStop?.()) {
				this.behind = true;
				return pulled;
			}
			if (!await this.read(source, signal)) {
				this.behind = false;
				return pulled;
			}
			pulled = true;
		}
		this.behind = true;
		return pulled;
	}

	/** The bounded decoded tail read so far. */
	tail(): string {
		return this.output.text();
	}

	/** One chunk from the cursor; false when there was nothing new. */
	private async read(
		source: OutputSource,
		signal?: AbortSignal,
	): Promise<boolean> {
		const { data, next } = await source.outputFrom(
			this.id, this.offset, signal);
		if (data.length === 0) return false;
		this.offset = next;
		this.output.append(data);
		return true;
	}
}
