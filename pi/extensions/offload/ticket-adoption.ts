/** pi-daemon — ambiguous submit recovery: find a shell ticket created
 *  recently for this session with the exact same command, so the caller
 *  adopts the daemon's copy instead of re-running the command locally. */

import type { DaemonTasks } from "./daemon-tasks.ts";

export class TicketAdoption {
	private static readonly WINDOW_SECONDS = 60;

	constructor(private readonly tasks: Pick<DaemonTasks, "list">) {}

	async recent(
		sessionFile: string | null,
		command: string,
	): Promise<string | null> {
		try {
			const tickets = await this.tasks.list(sessionFile);
			const cutoff = Date.now() / 1000 - TicketAdoption.WINDOW_SECONDS;
			const matches = tickets
				.filter((t) => t.kind === "shell" && t.command === command
					&& (t.created ?? 0) >= cutoff)
				.sort((a, b) => b.created - a.created);
			return matches[0]?.id ?? null;
		} catch {
			return null;
		}
	}
}
