/**
 * pi-daemon — progress lines on their way to a foreground wait.
 *
 * Ingestion publishes each reserved progress envelope here and the wait
 * that follows that peer subscribes while it holds. Publishing is a fan-out
 * to listeners that live inside this process: nothing is durable, nothing is
 * acknowledged, and a line nobody is waiting for is dropped.
 */

import type { CommsProgressNotice } from "./progress-protocol.ts";

/** Receives every progress line while subscribed. */
export type ProgressListener = (notice: CommsProgressNotice) => void;

export class CommsProgressFeed {
	private readonly listeners = new Set<ProgressListener>();

	/** Take every line published from now on; the returned call ends it. */
	subscribe(listener: ProgressListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	/** Hand one line to every current subscriber; a listener that throws
	 *  never costs the others their line. */
	publish(notice: CommsProgressNotice): void {
		for (const listener of [...this.listeners]) {
			try {
				listener(notice);
			} catch {
				// A subscriber's failure is its own; the message is kept.
			}
		}
	}
}
