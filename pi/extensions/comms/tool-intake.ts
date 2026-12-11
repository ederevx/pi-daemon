/**
 * pi-daemon — one tool page's way into the branch and the ledger.
 *
 * A foreground wait and a replay both hand their answer here: ingested
 * through the receiver when one is wired in, else logged without steering
 * (the tool result is the presentation). A page read from the live receive
 * position commits its cursor; a replay asks history explicitly and does
 * not move that position.
 */

import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";

import { CommsBranchLog } from "./branch-log.ts";
import type { CommsOutcome } from "./client.ts";
import type { CommsDelivery } from "./delivery.ts";
import type { CommsMessageLog } from "./message-log.ts";

export class CommsToolIntake {
	constructor(
		private readonly log: CommsMessageLog,
		private readonly delivery?: CommsDelivery,
	) {}

	async take(
		outcome: CommsOutcome,
		ctx: ExtensionToolContext | undefined,
		options: { node?: string; live: boolean } = { live: false },
	): Promise<{ presented: string[] } | undefined> {
		if (this.delivery) {
			const report = await this.delivery.ingest(outcome.answer, {
				steer: false,
				node: options.node,
			});
			if (options.live && report.cursor !== undefined) {
				this.delivery.acceptCursor(report.cursor, options.node);
			}
			return report;
		}
		this.log.record(outcome.answer, ctx);
		return undefined;
	}

	/** What the page presented: the intake's own report when the receiver
	 *  ran, else what this branch already recorded. */
	presented(
		report: { presented: string[] } | undefined,
		ctx?: ExtensionToolContext,
	): string[] {
		return report?.presented ?? CommsBranchLog.of(ctx as never).receivedIds();
	}
}
