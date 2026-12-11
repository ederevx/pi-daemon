/**
 * pi-daemon — the context measurement.
 *
 * One responsibility: read how much of the model's window the session is
 * using. A figure that cannot be read is undefined, never zero.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** One context reading: tokens in use, and the window they sit in. */
export interface SizeReading {
	tokens: number;
	window: number;
}

export class TaskMeasurement {
	/** Any failure reads as unknown: a missing figure never blocks. */
	read(
		ctx: Pick<ExtensionContext, "getContextUsage">,
	): SizeReading | undefined {
		try {
			const usage = ctx.getContextUsage();
			const tokens = usage?.tokens;
			const window = usage?.contextWindow;
			if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0) {
				return undefined;
			}
			if (typeof window !== "number" || !Number.isFinite(window) || window <= 0) {
				return undefined;
			}
			return { tokens, window };
		} catch {
			return undefined;
		}
	}
}
