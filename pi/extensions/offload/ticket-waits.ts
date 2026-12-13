/** pi-daemon — the explicit `result` and `watch` waits: a one-round
 *  probe or a blocking wait that streams the feed, then the release. */

import type {
	AgentToolUpdateCallback,
} from "@earendil-works/pi-coding-agent";

import {
	TicketGroupWait,
	WaitCancelled,
	type GroupOutcome,
} from "../tickets/group-wait.ts";
import { TicketFeed } from "../tickets/ticket-feed.ts";
import { TicketOutcome, type FeedTicket } from "../tickets/ticket-state.ts";
import type { DaemonTasks } from "./daemon-tasks.ts";
import { TicketIds } from "./ticket-ids.ts";
import { TicketRelease, type ToolAnswer } from "./ticket-release.ts";

export interface WaitParams {
	id?: string;
	ids?: string[];
	waitSeconds?: number;
}

export interface WaitCall {
	/** The tool invocation this wait belongs to, so the record names it. */
	toolCallId?: string;
	signal?: AbortSignal;
	onUpdate?: AgentToolUpdateCallback<any>;
	yieldNow(): boolean;
}

export class TicketWaits {
	constructor(private readonly tasks: DaemonTasks) {}

	async result(params: WaitParams, call: WaitCall): Promise<ToolAnswer> {
		return this.run(params, call, "first");
	}

	async watch(params: WaitParams, call: WaitCall): Promise<ToolAnswer> {
		return this.run(params, call, "all");
	}

	/** One call's wait: a probe or a blocking group wait, then its
	 *  release. A stop before any status was observed owes the caller a
	 *  plain answer, never a restarted request. */
	private async run(
		params: WaitParams,
		call: WaitCall,
		mode: "first" | "all",
	): Promise<ToolAnswer> {
		const ids = TicketIds.of(params);
		const release = new TicketRelease(this.tasks, ids);
		const bound = mode === "all" ? Infinity : params.waitSeconds ?? 0;
		const blocking = bound > 0;
		if (blocking) this.tasks.setSessionState("waiting", call.toolCallId);
		try {
			const outcome = blocking
				? await this.block(ids, mode, bound, call)
				: await this.probe(ids);
			return mode === "all"
				? await release.watch(outcome)
				: await release.result(outcome);
		} catch (error) {
			if (!(error instanceof WaitCancelled)) throw error;
			return release.unavailable(mode === "all" ? "watch" : "wait");
		} finally {
			if (blocking) this.tasks.setSessionState("busy", call.toolCallId);
		}
	}

	/** The group loop streams the feed and stops on mode, the bound, the
	 *  signal, or a queued message; the feed closes in every case. */
	private async block(
		ids: readonly string[],
		mode: "first" | "all",
		bound: number,
		call: WaitCall,
	): Promise<GroupOutcome> {
		const feed = new TicketFeed(ids, (frame) => {
			call.onUpdate?.({
				content: [{ type: "text", text: frame.text }],
				details: { streams: frame.streams },
			});
		});
		try {
			return await new TicketGroupWait(this.tasks.client).run({
				ids,
				mode,
				bound,
				signal: call.signal,
				shouldYield: call.yieldNow,
				feed,
				onObserved: (ticket) => this.tasks.consume(ticket.id),
			});
		} finally {
			feed.close();
		}
	}

	/** The result waitSeconds=0 path: one status list, with individual probes
	 *  for missing ids. Does not wait for ticket completion. */
	private async probe(ids: readonly string[]): Promise<GroupOutcome> {
		const listed = new Map<string, FeedTicket>();
		for (const ticket of await this.tasks.client.list()) {
			listed.set(ticket.id, ticket);
		}
		const records = new Map<string, FeedTicket>();
		for (const id of ids) {
			records.set(id, listed.get(id) ?? await this.tasks.probe(id));
		}
		return {
			records,
			completed: ids.filter(
				(id) => !TicketOutcome.isRunning(records.get(id)!.status)),
			running: ids.filter(
				(id) => TicketOutcome.isRunning(records.get(id)!.status)),
			streams: new Map(),
		};
	}
}
