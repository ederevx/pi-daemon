/**
 * pi-daemon — the multi-ticket wait loop.
 *
 * One call blocks on several tickets at once: each tick makes a single
 * unfiltered `client.list()` (every id's status in one exec), pulls each
 * running ticket's new output concurrently under a per-ticket chunk
 * budget, hands the statuses and streams to the feed, then sleeps
 * abortably until the next tick. It stops on mode `first` (any ticket
 * complete) or `all` (every ticket complete), the bound, the run's abort
 * signal, or a queued user message. An id missing from the list falls
 * back to a non-blocking `client.wait(id, 0)` so its error surfaces. A
 * pull failure is cosmetic: the final result always comes from
 * `outputAll`, so stream lag never truncates it.
 */

import { StatusObservation, type StatusSource } from "./status-observation.ts";
import { StreamPulls } from "./stream-pulls.ts";
import type { TicketFeed } from "./ticket-feed.ts";
import { TicketOutcome, type FeedTicket } from "./ticket-state.ts";
import type { OutputSource, TicketStream } from "./ticket-stream.ts";
import { WaitBound, type WaitLimits } from "./wait-bound.ts";

export { WaitCancelled } from "./wait-cancelled.ts";

export type WaitMode = "first" | "all";

/** The client surface the loop needs; TicketClient satisfies it. */
export interface WaitClient extends OutputSource, StatusSource {}

export interface GroupWaitOptions extends WaitLimits {
	ids: readonly string[];
	mode: WaitMode;
	feed?: TicketFeed;
	/** Called each round for every id observed complete. */
	onObserved?: (ticket: FeedTicket) => void;
}

export interface GroupOutcome {
	records: Map<string, FeedTicket>;
	completed: string[];
	running: string[];
	streams: Map<string, TicketStream>;
}

export class TicketGroupWait {
	private readonly pulls: StreamPulls;

	constructor(
		private readonly client: WaitClient,
		private readonly pollMs = 1000,
	) {
		this.pulls = new StreamPulls(client);
	}

	async run(options: GroupWaitOptions): Promise<GroupOutcome> {
		const bound = new WaitBound(options, this.pollMs);
		const status = new StatusObservation(this.client, options.ids, bound);
		try {
			bound.begin();
			for (;;) {
				const outcome = this.outcome(options.ids, await status.next());
				for (const id of outcome.completed) {
					options.onObserved?.(outcome.records.get(id)!);
				}
				if (this.satisfied(options.mode, outcome) || bound.stopped()) {
					return outcome;
				}
				if (options.feed) {
					await this.pulls.pull(outcome.running, bound);
					// Past the bound the wait ends on the records in hand
					// instead of streaming another frame.
					if (bound.stopped()) return outcome;
					this.publish(options.feed, options.ids, outcome, bound.elapsed());
				}
				await bound.pause();
				// An expired pause must not buy another status round.
				if (bound.stopped()) return outcome;
			}
		} finally {
			bound.end();
		}
	}

	private outcome(
		ids: readonly string[],
		records: Map<string, FeedTicket>,
	): GroupOutcome {
		const running = (id: string): boolean =>
			TicketOutcome.isRunning(records.get(id)!.status);
		return {
			records,
			completed: ids.filter((id) => !running(id)),
			running: ids.filter(running),
			streams: this.pulls.streams,
		};
	}

	private satisfied(mode: WaitMode, outcome: GroupOutcome): boolean {
		return mode === "first"
			? outcome.completed.length > 0
			: outcome.running.length === 0;
	}

	private publish(
		feed: TicketFeed,
		ids: readonly string[],
		outcome: GroupOutcome,
		elapsed: number,
	): void {
		feed.update(
			ids.map((id) => outcome.records.get(id)!), outcome.streams, elapsed);
		feed.deliverIfChanged();
	}
}
