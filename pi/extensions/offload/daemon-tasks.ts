/** pi-daemon — session-side task tracking: the client, the environment
 *  and the ticket fetches. No watcher: a submitted ticket is never waited
 *  on behind the agent's back. */

import type { ProcessRunner } from "../daemon.ts";
import type { RunState } from "../session-state/publisher.ts";
import { SessionKey } from "./session-key.ts";
import { TicketClient } from "./ticket-client.ts";
import { TicketEnvironment } from "./ticket-environment.ts";
import type { Ticket } from "./ticket-record.ts";

export class DaemonTasks {
	readonly client: TicketClient;
	private readonly environment = new TicketEnvironment();

	constructor(runner: ProcessRunner) {
		this.client = new TicketClient(runner);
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
		return this.client.submit(
			SessionKey.of(sessionFile), cwd, command,
			this.environment.withShell(extraEnv), timeout);
	}

	status(id: string): Promise<Ticket> {
		return this.client.wait(id, 0);
	}

	cancel(id: string): Promise<Ticket> {
		return this.client.cancel(id);
	}

	list(sessionFile: string | null): Promise<Ticket[]> {
		return this.client.list(SessionKey.of(sessionFile));
	}
}
