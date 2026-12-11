/** pi-daemon — the explicit `result` and `watch` releases: completed
 *  tickets' full output, the still-running summary or streamed tails,
 *  and the plain answer a stop before any status owes. */

import type { GroupOutcome } from "../tickets/group-wait.ts";
import type { FeedTicket } from "../tickets/ticket-state.ts";
import type { DaemonTasks } from "./daemon-tasks.ts";
import { TicketResult } from "./ticket-result.ts";

export interface ToolAnswer {
	content: Array<{ type: "text"; text: string }>;
	details: unknown;
}

export class TicketRelease {
	constructor(
		private readonly tasks: Pick<DaemonTasks, "client" | "unconsume">,
		private readonly ids: readonly string[],
	) {}

	/** Every completed ticket's full output, then the still-running
	 *  summary. A single id keeps the legacy wording; a failed fetch
	 *  re-arms delivery instead of losing the result. */
	async result(outcome: GroupOutcome): Promise<ToolAnswer> {
		const blocks = await this.completed(outcome);
		if (outcome.running.length > 0) {
			blocks.push(this.ids.length === 1
				? TicketRelease.stillRunning(outcome.records.get(this.ids[0])!)
				: TicketRelease.allStillRunning(outcome.running, outcome.records));
		}
		return this.answer(blocks.join("\n"), outcome);
	}

	/** Completed tickets from `outputAll`, still-running ones from the
	 *  stream tail, plus the early-release note. */
	async watch(outcome: GroupOutcome): Promise<ToolAnswer> {
		const blocks = await this.completed(outcome);
		for (const id of outcome.running) {
			blocks.push(TicketResult.format(
				outcome.records.get(id)!,
				outcome.streams.get(id)?.tail() ?? ""));
		}
		let text = blocks.join("\n");
		if (outcome.running.length > 0) {
			text += "\n[watch released early; the ticket keeps running and " +
				"its result will still be delivered when it finishes]";
		}
		return this.answer(text, outcome);
	}

	/** A stop before any status was observed owes the caller a plain
	 *  answer, never a restarted request. */
	unavailable(call: "wait" | "watch"): ToolAnswer {
		return {
			content: [{
				type: "text",
				text: `pi-daemon: the ${call} for ${this.ids.join(", ")} ` +
					`ended before ticket status was available; ` +
					`re-call daemon_tasks result when calm.`,
			}],
			details: { ids: this.ids, statusUnavailable: true },
		};
	}

	private async completed(outcome: GroupOutcome): Promise<string[]> {
		const blocks: string[] = [];
		for (const id of outcome.completed) {
			const ticket = outcome.records.get(id)!;
			try {
				blocks.push(TicketResult.format(ticket,
					await this.tasks.client.outputAll(id)));
			} catch (error) {
				this.tasks.unconsume(id, ticket.command);
				if (this.ids.length === 1) throw error;
				blocks.push(TicketRelease.fetchFailed(ticket, error));
			}
		}
		return blocks;
	}

	private answer(text: string, outcome: GroupOutcome): ToolAnswer {
		return {
			content: [{ type: "text", text }],
			details: this.ids.length === 1
				? { ticket: outcome.records.get(this.ids[0]) }
				: { tickets: this.ids.map((id) => outcome.records.get(id)) },
		};
	}

	/** The single-ticket release text, byte-for-byte unchanged. */
	private static stillRunning(ticket: FeedTicket): string {
		return `ticket ${ticket.id} still running: ${ticket.command}\n` +
			`The result will still be delivered automatically when it finishes, or ` +
			`re-call daemon_tasks result ${ticket.id} with wait to block again ` +
			`(the wait is interruptible and yields early when a message is queued).`;
	}

	/** The multi-ticket release summary for the ids still running. */
	private static allStillRunning(
		ids: readonly string[],
		records: Map<string, FeedTicket>,
	): string {
		const names = ids.map((id) => {
			const ticket = records.get(id)!;
			return `${ticket.id} (${ticket.command})`;
		}).join(", ");
		return `Still running: ${names}\n` +
			`Their results will still be delivered automatically when they finish, ` +
			`or re-call daemon_tasks result with ids ${ids.join(",")} and wait to ` +
			`block again (the wait is interruptible and yields early when a message ` +
			`is queued).`;
	}

	/** A completed ticket whose output fetch failed: delivery is re-armed. */
	private static fetchFailed(ticket: FeedTicket, error: unknown): string {
		const reason = error instanceof Error ? error.message : String(error);
		return `ticket ${ticket.id} ${ticket.status}: output fetch failed ` +
			`(${reason}); its result will still be delivered automatically.`;
	}
}
