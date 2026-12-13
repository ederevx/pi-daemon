/** pi-daemon — the offload extension's registration composition. */

import {
	createBashTool,
	createLocalBashOperations,
	type BashOperations,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

import { ProcessRunner } from "../daemon.ts";
import { ToolCompletionCalls } from "../completion/calls.ts";
import { COMPLETION_VERSION } from "../completion/protocol.ts";
import { ToolCompletionService } from "../completion/service.ts";
import { ToolCompletionTool } from "../completion/tool.ts";
import { OffloadPolicy } from "../settings/offload-policy.ts";
import { RunStatePublisher } from "../session-state/publisher.ts";
import { DaemonTasks } from "./daemon-tasks.ts";
import { DaemonTasksDock } from "./daemon-tasks-dock.ts";
import { DaemonTasksTool } from "./daemon-tasks-tool.ts";
import { OffloadedBash } from "./offloaded-bash.ts";
import { SessionKey } from "./session-key.ts";
import { SleepGuard } from "./sleep-guard.ts";
import { TicketClient } from "./ticket-client.ts";
import { TicketNotification } from "./ticket-notification.ts";
import type { Ticket } from "./ticket-record.ts";

export class OffloadExtension {
	private readonly tasks: DaemonTasks;
	private readonly policy = new OffloadPolicy();
	private readonly guard = new SleepGuard();

	constructor(private readonly pi: ExtensionAPI) {
		this.tasks = new DaemonTasks(
			new ProcessRunner((file, args, options) => pi.exec(file, args, options)),
			(message, options) => { void pi.sendMessage(message, options); });
	}

	/** Registration order is part of the contract. */
	register(): void {
		this.registerCard();
		const bash = this.registerBash();
		const stopCompletion = this.registerCompletion(bash);
		new DaemonTasksTool(this.tasks, this.policy, this.guard).register(this.pi);
		this.hookSession(stopCompletion);
		this.registerDock();
	}

	/** Completion card: pi's custom-message shell, one line collapsed
	 *  (outcome-colored) and the full result when the user expands it. */
	private registerCard(): void {
		this.pi.registerMessageRenderer("daemon-task", (message, { expanded, outputPad }, theme) => {
			const ticket = (message.details as { ticket?: Ticket } | undefined)?.ticket;
			if (!ticket) return undefined;
			const content = typeof message.content === "string" ? message.content : "";
			return new TicketNotification(ticket, content, theme)
				.component(expanded, outputPad);
		});
	}

	/** The offload backend lives in OffloadedBash; this composes it with
	 *  the local fallback, the daemon, and the same offload policy the
	 *  onboarding gate consults. The completion calls own the per-call
	 *  mark that tells a caller the result it got is an acknowledgment. */
	private registerBash(): string {
		const localBash: BashOperations = createLocalBashOperations();
		const completions = new ToolCompletionCalls();
		const backend = new OffloadedBash(
			localBash, this.tasks, this.policy, completions, this.guard);
		// bash tool override: same schema, renderers, prompt snippet, and
		// result shape as the built-in; only the execution backend changes,
		// plus one guideline telling agents about the background hand-off.
		const bashTool = createBashTool(process.cwd(), { operations: backend });
		Object.assign(bashTool, {
			promptGuidelines: [
				"You can inspect PI_* environment variables for current model and session details.",
				"When offloading is enabled, call pre_daemon once per session before " +
					"using bash.",
				"When offloading is enabled, every bash call is handed to pi-daemon as a " +
					"ticket whose result is steered in automatically, so keep calling tools " +
					"instead of sleeping or polling - a `sleep` call is refused; to block for " +
					"a ticket before the next step, call daemon_tasks result <id> " +
					"waitSeconds=<seconds>.",
			],
		});
		completions.attach(bashTool);
		this.pi.registerTool(bashTool);
		return bashTool.name;
	}

	/** A caller that receives bash's acknowledgment learns from
	 *  `details.toolCompletion` that the output is still coming, and asks
	 *  the advertised resolver for it. The capability names the resolver by
	 *  its registered name, so no consumer hardcodes this package, the bash
	 *  tool, or the ticket syntax. */
	private registerCompletion(bash: string): () => void {
		const completionTool = new ToolCompletionTool(
			this.tasks, TicketClient.WAIT_CHUNK_SECONDS);
		completionTool.register(this.pi);
		const completionService = new ToolCompletionService(this.pi.events, [
			{
				tool: bash,
				versions: [COMPLETION_VERSION],
				resolver: { name: ToolCompletionTool.NAME },
			},
		]);
		return completionService.start();
	}

	private hookSession(stopCompletion: () => void): void {
		this.pi.on("session_start", async (_event, ctx) => {
			RunStatePublisher.shared.resume();
			await this.tasks.rearm(ctx?.sessionManager?.getSessionFile?.() ?? null);
		});
		this.pi.on("session_shutdown", async (event) => {
			stopCompletion();
			this.tasks.stopWatching();
			// Only a quit ends the process; a reload or a session switch keeps
			// it, and the replacement runtime's publishes must still land.
			RunStatePublisher.shared.stop(event?.reason);
		});
	}

	/** User-facing dock: see every daemon ticket, cancel running ones,
	 *  remove finished ones. Cancelling notifies the owning session's own
	 *  watcher (a follow-up message) whenever that session still exists. */
	private registerDock(): void {
		this.pi.registerCommand("daemon-tasks", {
			description:
				"Browse daemon tickets (all sessions); cancel running, remove finished",
			handler: async (_args, cmdCtx) => {
				if (cmdCtx.mode !== "tui") {
					cmdCtx.ui?.notify?.("daemon-tasks requires the interactive TUI", "warning");
					return;
				}
				// Identity comes from the command context, not the shell-only
				// PI_SESSION_FILE env: a non-hosted session has no env key, so
				// the dock would otherwise look for its tickets under
				// "standalone" while the tool listed them under the file stem.
				await new DaemonTasksDock(
					this.tasks.client,
					SessionKey.of(cmdCtx.sessionManager?.getSessionFile?.()),
				).run(cmdCtx.ui);
			},
		});
	}
}
