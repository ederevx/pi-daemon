/**
 * pi-daemon — the measured size of the work.
 *
 * One responsibility: take a context reading, compare it with the reading
 * the last assessment recorded, and say whether the work has grown past the
 * band. A figure that cannot be read (no model, no window, or the gap
 * between a compaction and the next response) is unknown, never zero: it
 * re-arms the gate instead of passing for a measurement. A receipt taken
 * without one re-arms as soon as a reading exists, because nothing else
 * could show how far the work has grown since.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { DelegationPolicy } from "../settings/delegation-policy.ts";
import type { DelegationSnapshot } from "./ledger.ts";
import { TaskMeasurement } from "./task-measurement.ts";
import type { SizeReading } from "./task-measurement.ts";

export type { SizeReading } from "./task-measurement.ts";

/** What the measurement says about the current work. */
export interface TaskSize {
	reading?: SizeReading;
	/** Context growth since the receipt, as a share of the window. */
	grownPercent?: number;
	compacted: boolean;
	/** Past the band: the last assessment no longer covers the work. */
	outgrown: boolean;
}

export class TaskSizer {
	constructor(
		private readonly policy: Pick<DelegationPolicy, "bandPercent">,
		private readonly measurement: TaskMeasurement = new TaskMeasurement(),
	) {}

	measure(
		ctx: Pick<ExtensionContext, "getContextUsage">,
		snapshot: DelegationSnapshot,
	): TaskSize {
		const reading = this.measurement.read(ctx);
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
		return {
			reading,
			grownPercent,
			compacted: snapshot.compacted,
			outgrown,
		};
	}
}
