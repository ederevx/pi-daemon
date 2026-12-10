/**
 * pi-daemon — the measured size of the work.
 *
 * One responsibility: read the session's context usage, compare it with the
 * reading the last assessment recorded, and say whether the work has grown
 * past the band, and whether it is large enough to split at all. A figure
 * that cannot be read (no model, no window, or the gap between a compaction
 * and the next response) is unknown, never zero: an assessed session is not
 * blocked on a measurement nobody has.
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
	/** At or past the split threshold; unknown when nothing can be read. */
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
		const outgrown = band > 0 && snapshot.receipt !== undefined
			&& (snapshot.compacted
				|| (grownPercent !== undefined && grownPercent >= band));
		const largePercent = this.policy.largePercent();
		const large = snapshot.compacted ? true
			: reading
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
			if (!usage || usage.tokens === null || !(usage.contextWindow > 0)) {
				return undefined;
			}
			return { tokens: usage.tokens, window: usage.contextWindow };
		} catch {
			return undefined;
		}
	}
}
