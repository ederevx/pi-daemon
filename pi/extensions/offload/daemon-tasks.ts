/** pi-daemon — session-side task tracking: the client, the environment
 *  and the watcher registry, and the one delivered message shape. */

import type { ProcessRunner } from "../daemon.ts";
import type { RunState } from "../session-state/publisher.ts";
import { TicketOutcome } from "../tickets/ticket-state.ts";
import { SessionKey } from "./session-key.ts";
import { TicketClient } from "./ticket-client.ts";
import { TicketEnvironment } from "./ticket-environment.ts";
import { TicketResult } from "./ticket-result.ts";
import type { Ticket } from "./ticket-record.ts";
import { TicketWatchers } from "./ticket-watchers.ts";

export type SendMessage = (
	message: {
		customType: string;
		content: string;
		display: boolean;
		details?: unknown;
	},
	options: { triggerTurn: boolean; deliverAs: "steer" | "followUp" },
) => void;

export class DaemonTasks {
	/** The pi-rc surface; exposed for the bash backend's wait/output. */
	readonly client: TicketClient;
	private readonly environment = new TicketEnvironment();
	private readonly watchers: TicketWatchers;

	constructor(
		runner: ProcessRunner,
		private readonly send: SendMessage,
	) {
		this.client = new TicketClient(runner);
		this.watchers = new TicketWatchers(this.client,
			(command, ticket, output) => this.deliver(command, ticket, output));
	}

	/** Publishes a run-state for this session (pi-rc state <key> <state>),
	 *  fire-and-forget: one cheap pi-rc exec, all errors swallowed. A
	 *  blocking wait names the invocation it holds, so the record shows
	 *  which call the session is waiting on. */
	setSessionState(state: RunState, callId?: string): void {
		void this.client.setState(SessionKey.of(), state, false, callId)
			.catch(() => {});
	}

	async submit(
		sessionFile: string | null,
		cwd: string,
		command: string,
		extraEnv: Record<string, string> = {},
		timeout?: number,
	): Promise<string> {
		const id = await this.client.submit(
			SessionKey.of(sessionFile), cwd, command,
			this.environment.withShell(extraEnv), timeout);
		this.watchers.arm(id, command);
		return id;
	}

	status(id: string): Promise<Ticket> {
		return this.client.wait(id, 0);
	}

	/** One non-blocking status probe for `result` with waitSeconds=0. A ticket
	 *  already complete is marked consumed here so its armed delivery
	 *  watcher never steers a duplicate. */
	async probe(id: string): Promise<Ticket> {
		const ticket = await this.client.wait(id, 0);
		if (!TicketOutcome.isRunning(ticket.status)) this.consume(id);
		return ticket;
	}

	/** Marks an observed-complete ticket consumed so its armed delivery
	 *  watcher stays silent. */
	consume(id: string): void {
		this.watchers.consume(id);
	}

	/** Undoes a consume whose output fetch failed. */
	unconsume(id: string, command: string): void {
		this.watchers.unconsume(id, command);
	}

	async cancel(id: string): Promise<Ticket> {
		this.watchers.disarm(id);
		return this.client.cancel(id);
	}

	list(sessionFile: string | null): Promise<Ticket[]> {
		return this.client.list(SessionKey.of(sessionFile));
	}

	/** session_start: re-arm watchers for this session's still-running
	 *  tickets so results survive crashes and restarts. */
	async rearm(sessionFile: string | null): Promise<void> {
		try {
			const tickets = await this.list(sessionFile);
			for (const ticket of tickets) {
				if (TicketOutcome.isRunning(ticket.status)) {
					this.watchers.arm(ticket.id, ticket.command);
				}
			}
		} catch {
			// daemon unavailable; nothing to re-arm
		}
	}

	/** session_shutdown: stop in-process watchers and drop the consumed
	 *  markers; the tickets keep running daemon-side. */
	stopWatching(): void {
		this.watchers.disarmAll();
	}

	/** The delivered message: a visible card whose renderer collapses it
	 *  to one outcome-colored line, expanding to the full result. Steer,
	 *  not followUp: it must reach the agent after its current tool calls
	 *  but before its next model call, so it learns the task completed
	 *  instead of re-running it. A turn started this way emits no
	 *  before_agent_start, so the record is set busy first. */
	private deliver(command: string, ticket: Ticket, output: string): void {
		this.setSessionState("busy");
		this.send(
			{
				customType: "daemon-task",
				content: `Background task finished: ${command}\n${TicketResult.format(ticket, output)}`,
				display: true,
				details: { ticket },
			},
			{ triggerTurn: true, deliverAs: "steer" },
		);
	}
}
