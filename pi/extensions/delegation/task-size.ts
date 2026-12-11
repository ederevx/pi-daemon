/**
 * pi-daemon — the measured size of the work.
 *
 * One responsibility: read the session's context usage, compare it with the
 * reading the last assessment recorded, and say whether the work has grown
 * past the band, and whether it is large enough to split at all. A figure
 * that cannot be read (no model, no window, or the gap between a compaction
 * and the next response) is unknown, never zero, and never large: it re-arms
 * the gate instead of passing for a measurement. A receipt taken without one
 * re-arms as soon as a reading exists, because nothing else could show how far
 * the work has grown since.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { DelegationPolicy } from "../settings/delegation-policy.ts";
import type { DelegationSnapshot } from "./ledger.ts";

/** One context reading: tokens in use, and the window they sit in. */
export interface SizeReading {
	tokens: number;
	window: number;
}

/** What the measurement says about the current work. */
export interface TaskSize {
	reading?: SizeReading;
	/** Context growth since the receipt, as a share of the window. */
	grownPercent?: number;
	compacted: boolean;
	/** Past the band: the last assessment no longer covers the work. */
	outgrown: boolean;
	/** At or past the split threshold; unknown when nothing can be read, and
	 *  unknown is never large. */
	large?: boolean;
	/** The threshold `large` was judged against, for the refusal's words. */
	largePercent: number;
}

export class TaskSizer {
	constructor(
		private readonly policy: Pick<DelegationPolicy, "bandPercent" | "largePercent">,
	) {}

	measure(
		ctx: Pick<ExtensionContext, "getContextUsage">,
		snapshot: DelegationSnapshot,
	): TaskSize {
		const reading = this.read(ctx);
		const from = snapshot.receipt?.reading;
		const grownPercent = reading && from
			? Math.max(0, (reading.tokens - from.tokens) / reading.window * 100)
			: undefined;
		const band = this.policy.bandPercent();
		const rebaseline = snapshot.receipt !== undefined
			&& snapshot.receipt.reading === undefined && reading !== undefined;
		const outgrown = snapshot.receipt !== undefined
			&& (rebaseline || snapshot.compacted
				|| (band > 0 && grownPercent !== undefined && grownPercent >= band));
		const largePercent = this.policy.largePercent();
		const large = reading
			? reading.tokens / reading.window * 100 >= largePercent
			: undefined;
		return {
			reading,
			grownPercent,
			compacted: snapshot.compacted,
			outgrown,
			large,
			largePercent,
		};
	}

	/** Any failure reads as unknown: a missing figure never blocks. */
	private read(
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
