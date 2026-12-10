/**
 * pi-daemon — the measured size of the work.
 *
 * One responsibility: read the session's context usage, compare it with the
 * reading the last assessment recorded, and say whether the work has grown
 * past the band. A figure that cannot be read (no model, no window, or the
 * gap between a compaction and the next response) is unknown, never zero:
 * an assessed session is not blocked on a measurement nobody has.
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
	large: boolean;
}

export class TaskSizer {
	constructor(
		private readonly policy: Pick<DelegationPolicy, "bandPercent">,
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
		const large = band > 0 && snapshot.receipt !== undefined
			&& (snapshot.compacted
				|| (grownPercent !== undefined && grownPercent >= band));
		return { reading, grownPercent, compacted: snapshot.compacted, large };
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
