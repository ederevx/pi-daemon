/** pi-daemon — hands a frame to the tool's update callback when its text
 *  changed, until the final result supersedes the feed. */

import type { StreamDetail } from "./feed-observations.ts";

/** One delivered revision: the model-facing text and the view's data. */
export interface FeedFrame {
	text: string;
	streams: StreamDetail[];
}

export class FeedDelivery {
	private lastText = "";
	private closed = false;

	constructor(private readonly deliver: (frame: FeedFrame) => void) {}

	/** The host's callback must never be able to break the wait. */
	offer(build: () => FeedFrame): void {
		if (this.closed) return;
		const frame = build();
		if (frame.text === this.lastText) return;
		this.lastText = frame.text;
		try {
			this.deliver(frame);
		} catch {
			// The renderer owns its own failures; the wait goes on.
		}
	}

	close(): void {
		this.closed = true;
	}
}
