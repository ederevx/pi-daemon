/** pi-daemon — the offloading bash backend: submits every command to the
 *  daemon and returns a successful claim at once, so the daemon always
 *  owns execution and no task holds the agent. The submit-armed delivery
 *  watcher waits on the ticket and reports the full result as one steer;
 *  a bash timeout travels with the ticket and is enforced daemon-side.
 *  Falls back to the local shell only when the daemon was never in play.
 *  Owns its fallback backend and its per-call state. */

import type { BashOperations } from "@earendil-works/pi-coding-agent";

import type { ToolCompletionCalls } from "../completion/calls.ts";
import type { OffloadPolicy } from "../settings/offload-policy.ts";
import { DaemonUnavailable } from "./daemon-unavailable.ts";
import type { DaemonTasks } from "./daemon-tasks.ts";
import { SleepGuard } from "./sleep-guard.ts";
import { TicketAdoption } from "./ticket-adoption.ts";
import { TicketEnvironment } from "./ticket-environment.ts";

export class OffloadedBash implements BashOperations {
	private readonly adoption: TicketAdoption;

	constructor(
		private readonly localBash: BashOperations,
		private readonly tasks: DaemonTasks,
		private readonly policy: Pick<OffloadPolicy, "enabled">,
		private readonly completions: ToolCompletionCalls,
		private readonly guard: SleepGuard,
	) {
		this.adoption = new TicketAdoption(tasks);
	}

	private offloadDisabled(): boolean {
		return !this.policy.enabled();
	}

	exec: BashOperations["exec"] = async (command, cwd, { onData, signal, timeout, env }) => {
		if (this.offloadDisabled()) {
			return this.localBash.exec(command, cwd, { onData, signal, timeout, env });
		}
		if (this.guard.blocks(command)) {
			// A waiting command is a hand-off the agent is trying to bridge
			// itself. Refuse it before the daemon sees it and name the two
			// real continuations: keep calling tools, or block with the
			// task tool.
			onData(Buffer.from(
				`[pi-daemon] refused \`sleep\`: a handed-off command is already ` +
				`daemon-owned, so its result is steered in automatically - keep ` +
				`calling tools instead. To block for a ticket, call ` +
				`daemon_tasks result <id> waitSeconds=<seconds> (daemon_tasks list ` +
				`finds the id).\n`));
			return { exitCode: 1 };
		}
		const sessionFile =
			typeof env?.PI_SESSION_FILE === "string" ? env.PI_SESSION_FILE : null;
		let id: string;
		try {
			id = await this.tasks.submit(
				sessionFile, cwd, command, TicketEnvironment.session(env), timeout);
		} catch (exc) {
			if (!(exc instanceof DaemonUnavailable) || !exc.ambiguous) {
				// Daemon unreachable (contact never established) or a
				// deterministic refusal: the command never started in
				// the daemon, so local fallback is safe and exclusive.
				return this.localBash.exec(command, cwd, { onData, signal, timeout, env });
			}
			// Ambiguous: the ticket may already be running. Adopt a
			// matching recent ticket instead of re-running locally.
			const adopted = await this.adoption.recent(sessionFile, command);
			if (adopted === null) {
				onData(Buffer.from(
					`[pi-daemon submit outcome unknown; NOT re-running ` +
					`locally to avoid duplication - check daemon_tasks ` +
					`list to locate the ticket]\n`));
				return { exitCode: 1 };
			}
			id = adopted;
		}
		// Handed off: the ticket is daemon-owned from here. The delivery
		// watcher armed by submit() waits on it and steers the full result
		// in before the next model call, so the agent never bridges the
		// deferral itself. The claim is a success - never the stock tool's
		// null exit code, which renders as both a failure and a hand-off
		// the agent could respond to. The claim also advertises the ticket
		// and its two continuations, so an agent that reaches for a sleep
		// instead learns it may simply keep calling tools (the result is
		// steered in) or block explicitly with daemon_tasks result.
		// Handed off: this call's result is an acknowledgment, so it is marked
		// pending on the operation it started and a caller that needs the
		// output can resolve it instead of forwarding the claim. The local
		// fallback above stays unmarked, which means final.
		this.completions.pending({ ticket: id });
		onData(Buffer.from(
			`[pi-daemon] ticket ${id} taken by the daemon; the result is ` +
			`steered in automatically.\n` +
			`Block with daemon_tasks result ${id} waitSeconds=<seconds>, or keep ` +
			`calling commands.\n`));
		return { exitCode: 0 };
	};
}
