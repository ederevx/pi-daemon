/**
 * Command offloading for Pi — shell commands become daemon-owned tickets.
 *
 * The extension overrides the built-in `bash` tool with a variant whose
 * execution backend submits the command to pi-daemon as a ticket and
 * returns a successful claim at once: the daemon always owns execution,
 * no task holds the agent, and the call never returns the stock tool's
 * null-exit hand-off error. The submit-armed delivery watcher waits on
 * the daemon-owned ticket and steers the full result in before the next
 * model call, so the agent never has to bridge the deferral itself.
 * Output is delivered in ONE GO when the command finishes (nothing is
 * streamed into the tool result while it runs), so agents read a
 * complete result exactly once. Two departures from the stock backend,
 * both deliberate:
 *
 * - The daemon owns the process from the first instant; a bash `timeout`
 *   supplied to the tool is forwarded to the daemon, which enforces it
 *   daemon-side, so a timed-out ticket is reported failed when its
 *   deferred result arrives.
 * - If the daemon is unreachable, execution falls back to pi's local
 *   shell backend transparently — the agent only ever sees normal bash
 *   behavior. PI_OFFLOAD=off (or `piDaemon.offload.enabled=false`)
 *   disables offloading entirely, and the shell then runs locally with no
 *   onboarding prerequisite.
 *
 * With offloading enabled the extension's bash tool is gated exactly like
 * the daemon tools: until `pre_daemon` has been called in the session, the
 * call is blocked instead of being submitted to the daemon or run locally.
 * That gate belongs to the pre-daemon extension, which asks this module's
 * OffloadPolicy whether offloading is on.
 *
 * Tickets survive everything else: they outlive the submitting session
 * (daemon-owned execution), are persisted in the daemon's tickets.json,
 * and a session that crashes or restarts re-arms watchers on
 * session_start so pending results still get delivered. The `daemon_tasks`
 * tool exposes the same machinery explicitly: background submission,
 * status, one-go result fetch, an active result wait that returns as
 * soon as the ticket finishes (interruptible, steerable, live elapsed
 * status), live watch (incremental output via partial updates),
 * cancel, and per-session listing.
 */

import type {
	ExtensionAPI,
	ExecOptions,
} from "@earendil-works/pi-coding-agent";
import {
	createBashTool,
	createLocalBashOperations,
	truncateTail,
	DynamicBorder,
	getSettingsListTheme,
	keyHint,
	type BashOperations,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
	Box,
	matchesKey,
	Text,
	truncateToWidth,
	visibleWidth,
	type Component,
	type TUI,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { ProcessRunner, resolvePiRc } from "./daemon.ts";
import { ToolCompletionCalls } from "./completion/calls.ts";
import { COMPLETION_VERSION } from "./completion/protocol.ts";
import { ToolCompletionService } from "./completion/service.ts";
import { ToolCompletionTool } from "./completion/tool.ts";
import { OffloadPolicy } from "./settings/offload-policy.ts";
import { RunStatePublisher } from "./session-state/publisher.ts";
import { DaemonUnavailable } from "./offload/daemon-unavailable.ts";
import { DaemonTasks } from "./offload/daemon-tasks.ts";
import { DaemonTasksDock } from "./offload/daemon-tasks-dock.ts";
import { OffloadedBash } from "./offload/offloaded-bash.ts";
import { SleepGuard } from "./offload/sleep-guard.ts";
import { SessionKey } from "./offload/session-key.ts";
import { TicketNotification } from "./offload/ticket-notification.ts";
import { TicketWaits } from "./offload/ticket-waits.ts";
import type { Ticket } from "./offload/ticket-record.ts";
import { TicketResult } from "./offload/ticket-result.ts";
import { TicketClient } from "./offload/ticket-client.ts";
import type {
	Ticket,
	TicketCost,
	TicketUsage,
} from "./offload/ticket-record.ts";
import { TicketStreamView } from "./tickets/stream-view.ts";

/** pi-rc exit codes: 4 = unreachable before any request landed (safe to
 *  run the task locally); 7 = the request was sent but the outcome is
 *  unknown — the daemon may have acted on it, so callers must adopt any
 *  matching ticket instead of re-running. */
const EXIT_NO_DAEMON = 4;
const EXIT_AMBIGUOUS = 7;

/** Longest single ticket-wait round trip, in seconds. */
const WAIT_CHUNK_SECONDS = 300;

export { TicketClient };
export type { DaemonTasks };
export type { Ticket, TicketCost, TicketUsage } from "./offload/ticket-record.ts";


/** The entry adapter the tests import. */
export function formatResult(ticket: Ticket, output: string): string {
	return TicketResult.format(ticket, output);
}

/** The owning session's stable key: the hosted session's short name
 *  when hosted, else the conversation file's stem, else "standalone". */
export function sessionKeyOf(sessionFile?: string | null): string {
	return SessionKey.of(sessionFile);
}

export default function (pi: ExtensionAPI) {
	const exec = (
		file: string,
		args: string[],
		options?: ExecOptions,
	) => pi.exec(file, args, options);
	const tasks = new DaemonTasks(new ProcessRunner(exec), (message, options) => {
		void pi.sendMessage(message, options);
	});
	const streamView = new TicketStreamView();
	const waits = new TicketWaits(tasks);
	// Completion card: pi's custom-message shell, one line collapsed
	// (outcome-colored) and the full result when the user expands it.
	pi.registerMessageRenderer("daemon-task", (message, { expanded, outputPad }, theme) => {
		const ticket = (message.details as { ticket?: Ticket } | undefined)?.ticket;
		if (!ticket) return undefined;
		const content = typeof message.content === "string" ? message.content : "";
		return new TicketNotification(ticket, content, theme)
			.component(expanded, outputPad);
	});
	const localBash: BashOperations = createLocalBashOperations();
	const policy = new OffloadPolicy();

	const disabled = () => !policy.enabled();

	// -- bash offloading -------------------------------------------------
	// The offload backend lives in the OffloadedBash class (module level);
	// this bootstrap composes it with the local fallback, the daemon, and
	// the same offload policy the onboarding gate consults. The completion
	// calls own the per-call mark that tells a caller the result it got is
	// an acknowledgment.
	const completions = new ToolCompletionCalls();
	const guard = new SleepGuard();
	const backend = new OffloadedBash(localBash, tasks, policy, completions, guard);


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
				"wait=<seconds>.",
		],
	});
	completions.attach(bashTool);
	pi.registerTool(bashTool);

	// -- deferred results ------------------------------------------------
	// A caller that receives bash's acknowledgment learns from
	// `details.toolCompletion` that the output is still coming, and asks the
	// advertised resolver for it. The capability names the resolver by its
	// registered name, so no consumer hardcodes this package, the bash tool,
	// or the ticket syntax.
	const completionTool = new ToolCompletionTool(tasks, WAIT_CHUNK_SECONDS);
	completionTool.register(pi);
	const completionService = new ToolCompletionService(pi.events, [
		{
			tool: bashTool.name,
			versions: [COMPLETION_VERSION],
			resolver: { name: ToolCompletionTool.NAME },
		},
	]);
	const stopCompletionService = completionService.start();

	// -- explicit task management tool -----------------------------------

	pi.registerTool({
		name: "daemon_tasks",
		label: "daemon tasks",
		description:
			"Manage pi-daemon tickets (submit, status, result, watch, " +
			"cancel, remove, list). Call pre_daemon for the " +
			"catalog and conventions.",
		promptGuidelines: [
			"Prefer daemon_tasks submit for builds, test suites, downloads " +
				"and other long-running commands: you keep working " +
				"immediately and the full result is delivered to you when " +
				"the task finishes. A blocking result wait is interruptible " +
				"and steerable; the ticket keeps running and its result is " +
				"still delivered on completion.",
			"A command whose point is to wait - a `sleep` or a polling " +
				"loop - is refused for submit too: submit real work and let " +
				"its result steer in, or block with `daemon_tasks result " +
				"<id> wait=<seconds>`.",
		],
		parameters: Type.Object({
			action: StringEnum(["submit", "status", "result", "watch", "cancel", "remove", "list"] as const),
			command: Type.Optional(Type.String({ description: "Shell command (submit)" })),
			cwd: Type.Optional(Type.String({ description: "Working directory (submit; default session cwd)" })),
			timeout: Type.Optional(Type.Number({ description: "Daemon-side timeout in seconds (submit)" })),
			id: Type.Optional(Type.String({ description: "Ticket id (status/result/watch/cancel)" })),
			ids: Type.Optional(Type.Array(Type.String(), {
				maxItems: 8,
				description: "Ticket ids for a multi-ticket result/watch (up to 8; ids wins over id)",
			})),
			wait: Type.Optional(Type.Number({ description: "Seconds to actively wait for result (result; default 0)" })),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			if (disabled()) {
				throw new Error("Command offloading is disabled (PI_OFFLOAD=off or piDaemon.offload.enabled=false)");
			}
			const sessionFile = ctx?.sessionManager?.getSessionFile?.() ?? null;
			switch (params.action) {
				case "submit": {
					if (!params.command) {
						throw new Error("submit needs a command");
					}
					if (guard.blocks(params.command)) {
						throw new Error(
							"[pi-daemon] refused `sleep` in daemon_tasks submit: " +
							"a ticket whose point is to wait has no work for the " +
							"daemon to own - submit real work and let its result " +
							"steer in, or block with daemon_tasks result <id> " +
							"wait=<seconds>.",
						);
					}
					const id = await tasks.submit(
						sessionFile,
						params.cwd || ctx?.cwd || process.cwd(),
						params.command,
						{},
						params.timeout,
					);
					return {
						content: [{
							type: "text",
							text: `ticket ${id} queued: ${params.command}\n` +
								`The result will be delivered automatically when it finishes; ` +
								`daemon_tasks status/result ${id} checks or fetches it sooner.`,
						}],
						details: { ticketId: id },
					};
				}
				case "status": {
					if (!params.id) throw new Error("status needs a ticket id");
					const ticket = await tasks.status(params.id);
					return {
						content: [{ type: "text", text: formatResult(ticket, "") }],
						details: { ticket },
					};
				}
				case "result":
					return await waits.result(params, {
						signal,
						onUpdate,
						yieldNow: () => Boolean(ctx?.hasPendingMessages?.()),
					});
				case "watch":
					return await waits.watch(params, {
						signal,
						onUpdate,
						yieldNow: () => Boolean(ctx?.hasPendingMessages?.()),
					});
				case "cancel": {
					if (!params.id) throw new Error("cancel needs a ticket id");
					const ticket = await tasks.cancel(params.id);
					return {
						content: [{
							type: "text",
							text: `ticket ${ticket.id} ${ticket.status}` +
								(ticket.error ? ` (${ticket.error})` : ""),
						}],
						details: { ticket },
					};
				}
			case "remove": {
					if (!params.id) throw new Error("remove needs a ticket id");
					await tasks.client.remove(params.id);
					return {
						content: [{ type: "text", text: `ticket ${params.id} removed` }],
						details: undefined,
					};
				}
				case "list": {
					const tickets = await tasks.list(sessionFile);
					if (!tickets.length) {
						return {
							content: [{ type: "text", text: "no tickets for this session" }],
							details: undefined,
						};
					}
					const lines = tickets.map((t) =>
						`${t.id}\t${t.status}\t${t.command.length > 80 ? t.command.slice(0, 77) + "..." : t.command}`);
					return {
						content: [{ type: "text", text: lines.join("\n") }],
						details: { tickets },
					};
				}
			}
			throw new Error(`unknown action: ${String(params.action)}`);
		},
		renderResult: (result, options, theme, context) =>
			streamView.render(result, options, theme, context),
	});

	pi.on("session_start", async (_event, ctx) => {
		RunStatePublisher.shared.resume();
		await tasks.rearm(ctx?.sessionManager?.getSessionFile?.() ?? null);
	});
	pi.on("session_shutdown", async (event) => {
		stopCompletionService();
		tasks.stopWatching();
		// Only a quit ends the process; a reload or a session switch keeps
		// it, and the replacement runtime's publishes must still land.
		RunStatePublisher.shared.stop(event?.reason);
	});

	// User-facing dock: see every daemon ticket, cancel running ones,
	// remove finished ones. Cancelling notifies the owning session's own
	// watcher (a follow-up message) whenever that session still exists.
	pi.registerCommand("daemon-tasks", {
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
				tasks.client,
				sessionKeyOf(cmdCtx.sessionManager?.getSessionFile?.()),
			).run(cmdCtx.ui);
		},
	});

}
