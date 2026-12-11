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
	AgentToolUpdateCallback,
	ExtensionAPI,
	ExecOptions,
} from "@earendil-works/pi-coding-agent";
import {
	createBashTool,
	createLocalBashOperations,
	truncateTail,
	DynamicBorder,
	getSettingsListTheme,
	getShellConfig,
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
import { SessionKey } from "./offload/session-key.ts";
import { TicketNotification } from "./offload/ticket-notification.ts";
import type { Ticket } from "./offload/ticket-record.ts";
import { TicketResult } from "./offload/ticket-result.ts";
import { TicketClient } from "./offload/ticket-client.ts";
import type {
	Ticket,
	TicketCost,
	TicketUsage,
} from "./offload/ticket-record.ts";
import { TicketFeed } from "./tickets/ticket-feed.ts";
import { TicketGroupWait, type GroupOutcome, WaitCancelled } from "./tickets/group-wait.ts";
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

/** The most tickets one call may block on: each waits on its own stream
 *  and the view shares a fixed line budget between them. */
const MAX_TICKET_IDS = 8;

/** The canonical ids for one call: `ids` when non-empty, else `[id]`,
 *  deduped in order and capped so the per-tick fan-out stays bounded. */
function resolveTicketIds(params: { id?: string; ids?: string[] }): string[] {
	const raw = params.ids && params.ids.length > 0
		? params.ids
		: (params.id ? [params.id] : []);
	const seen = new Set<string>();
	const ids: string[] = [];
	for (const id of raw) {
		if (seen.has(id)) continue;
		seen.add(id);
		ids.push(id);
	}
	if (ids.length === 0) throw new Error("a ticket id or ids is required");
	if (ids.length > MAX_TICKET_IDS) {
		throw new Error(`at most ${MAX_TICKET_IDS} ticket ids per call`);
	}
	return ids;
}

/** The single-ticket release text, byte-for-byte unchanged. */
function stillRunningText(ticket: Ticket): string {
	return `ticket ${ticket.id} still running: ${ticket.command}\n` +
		`The result will still be delivered automatically when it finishes, or ` +
		`re-call daemon_tasks result ${ticket.id} with wait to block again ` +
		`(the wait is interruptible and yields early when a message is queued).`;
}

/** The multi-ticket release summary for the ids still running. */
function stillRunningMulti(
	ids: readonly string[],
	records: Map<string, Ticket>,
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
function fetchFailedText(ticket: Ticket, error: unknown): string {
	const reason = error instanceof Error ? error.message : String(error);
	return `ticket ${ticket.id} ${ticket.status}: output fetch failed ` +
		`(${reason}); its result will still be delivered automatically.`;
}

/** A live feed whose frames become the tool's partial update. */
function streamFeed(
	ids: readonly string[],
	onUpdate: AgentToolUpdateCallback<any> | undefined,
): TicketFeed {
	return new TicketFeed(ids, (frame) => {
		onUpdate?.({
			content: [{ type: "text", text: frame.text }],
			details: { streams: frame.streams },
		});
	});
}

/** Runs a blocking wait: the group loop streams the feed and stops on
 *  mode, the bound, the signal, or a queued message; the feed closes in
 *  every case, including an error. */
async function runBlockingWait(
	tasks: DaemonTasks,
	ids: readonly string[],
	options: {
		mode: "first" | "all";
		bound: number;
		signal?: AbortSignal;
		yieldNow: () => boolean;
		feed: TicketFeed;
	},
): Promise<GroupOutcome> {
	try {
		return await new TicketGroupWait(tasks.client).run({
			ids,
			mode: options.mode,
			bound: options.bound,
			signal: options.signal,
			shouldYield: options.yieldNow,
			feed: options.feed,
			onObserved: (ticket) => tasks.consume(ticket.id),
		});
	} finally {
		options.feed.close();
	}
}

/** The `result` wait=0 path: one status list, with individual probes
 *  for missing ids. Does not wait for ticket completion. */
async function probeAll(
	tasks: DaemonTasks,
	ids: readonly string[],
): Promise<GroupOutcome> {
	const listed = new Map<string, Ticket>();
	for (const ticket of await tasks.client.list()) listed.set(ticket.id, ticket);
	const records = new Map<string, Ticket>();
	for (const id of ids) {
		records.set(id, listed.get(id) ?? await tasks.probe(id));
	}
	return {
		records,
		completed: ids.filter((id) => records.get(id)!.status !== "running"),
		running: ids.filter((id) => records.get(id)!.status === "running"),
		streams: new Map(),
	};
}

/** The result-action release: every completed ticket's full output, then
 *  the still-running summary. A single id keeps the legacy wording; a
 *  failed fetch re-arms delivery instead of losing the result. */
async function resultRelease(
	tasks: DaemonTasks,
	ids: readonly string[],
	outcome: GroupOutcome,
): Promise<{ content: Array<{ type: string; text: string }>; details: unknown }> {
	const blocks: string[] = [];
	for (const id of outcome.completed) {
		const ticket = outcome.records.get(id)!;
		try {
			blocks.push(formatResult(ticket, await tasks.client.outputAll(id)));
		} catch (error) {
			tasks.unconsume(id, ticket.command);
			if (ids.length === 1) throw error;
			blocks.push(fetchFailedText(ticket, error));
		}
	}
	if (outcome.running.length > 0) {
		blocks.push(ids.length === 1
			? stillRunningText(outcome.records.get(ids[0])!)
			: stillRunningMulti(outcome.running, outcome.records));
	}
	return {
		content: [{ type: "text", text: blocks.join("\n") }],
		details: ids.length === 1
			? { ticket: outcome.records.get(ids[0]) }
			: { tickets: ids.map((id) => outcome.records.get(id)) },
	};
}

/** The watch release: completed tickets from `outputAll`, still-running
 *  ones from the stream tail, plus the early-release note. */
async function watchRelease(
	tasks: DaemonTasks,
	ids: readonly string[],
	outcome: GroupOutcome,
): Promise<{ content: Array<{ type: string; text: string }>; details: unknown }> {
	const blocks: string[] = [];
	for (const id of outcome.completed) {
		const ticket = outcome.records.get(id)!;
		try {
			blocks.push(formatResult(ticket, await tasks.client.outputAll(id)));
		} catch (error) {
			tasks.unconsume(id, ticket.command);
			if (ids.length === 1) throw error;
			blocks.push(fetchFailedText(ticket, error));
		}
	}
	for (const id of outcome.running) {
		const ticket = outcome.records.get(id)!;
		blocks.push(formatResult(ticket, outcome.streams.get(id)?.tail() ?? ""));
	}
	let text = blocks.join("\n");
	if (outcome.running.length > 0) {
		text += "\n[watch released early; the ticket keeps running and " +
			"its result will still be delivered when it finishes]";
	}
	return {
		content: [{ type: "text", text }],
		details: ids.length === 1
			? { ticket: outcome.records.get(ids[0]) }
			: { tickets: ids.map((id) => outcome.records.get(id)) },
	};
}

/** The owning session's stable key: the hosted session's short name
 *  when hosted, else the conversation file's stem, else "standalone". */
export function sessionKeyOf(sessionFile?: string | null): string {
	return SessionKey.of(sessionFile);
}

/** The pi-rc subprocess surface: one method per client command. */
/** Ambiguous submit recovery: find a shell ticket created recently for
 *  this session with the exact same command, so the caller adopts the
 *  daemon's copy instead of re-running the command locally. */
async function adoptRecentShellTicket(
	tasks: DaemonTasks,
	sessionFile: string | null,
	command: string,
): Promise<string | null> {
	try {
		const tickets = await tasks.list(sessionFile);
		const cutoff = Date.now() / 1000 - 60;
		const matches = tickets
			.filter((t) => t.kind === "shell" && t.command === command
				&& (t.created ?? 0) >= cutoff)
			.sort((a, b) => b.created - a.created);
		return matches[0]?.id ?? null;
	} catch {
		return null;
	}
}

/** Pi's own shell, or empty when it cannot be resolved. An offloaded
 *  command must run in the same shell the local bash tool would, so the
 *  owner resolves this once and sends it to the daemon as PI_SHELL. */
function piShell(): string {
	try {
		return getShellConfig().shell;
	} catch {
		return "";
	}
}

/** The session env vars the offloaded command should inherit beyond the
 *  pi process environment pi-rc already forwards. */
function sessionEnvExtra(env?: NodeJS.ProcessEnv): Record<string, string> {
	const extra: Record<string, string> = {};
	if (!env) return extra;
	for (const key of [
		"PI_SESSION_ID",
		"PI_SESSION_FILE",
		"PI_PROVIDER",
		"PI_MODEL",
		"PI_REASONING_LEVEL",
	]) {
		const value = env[key];
		if (typeof value === "string" && value) extra[key] = value;
	}
	return extra;
}

/** Refuses a bash call whose point is to wait. A handed-off command is
 *  already daemon-owned and its result is steered in automatically, so a
 *  blocking wait belongs to `daemon_tasks result ... wait`, never to a
 *  `sleep`. Only command positions count, so a `sleep` word in an
 *  argument (`grep sleep file`) is not a wait and stays allowed. */
class SleepGuard {
	/** Words that still leave `sleep` the first real command word. */
	private static readonly LAUNCHERS = new Set([
		"sudo", "nohup", "time", "env", "command", "exec", "timeout",
	]);

	/** True when any command in the compound line is a sleep call. */
	blocks(command: string): boolean {
		return command
			.split(/\n|[;&|()]+/)
			.some((segment) => this.sleeps(segment.trim().split(/\s+/)));
	}

	/** True when the segment's first real word is `sleep`, skipping
	 *  leading assignments, options, durations, shell keywords, and
	 *  launchers. */
	private sleeps(words: string[]): boolean {
		for (const word of words) {
			if (!word) continue;
			if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) continue;
			if (/^-/.test(word)) continue;
			if (/^[0-9.]+[smhd]?$/.test(word)) continue;
			if (word === "do" || word === "then" || word === "else") continue;
			if (SleepGuard.LAUNCHERS.has(word)) continue;
			return word === "sleep";
		}
		return false;
	}
}

/** The shared guard: stateless, so one instance serves every call. */
const SLEEP_GUARD = new SleepGuard();

/** The offloading bash backend: submits every command to the daemon and
 *  returns a successful claim at once, so the daemon always owns
 *  execution and no task holds the agent. The submit-armed delivery
 *  watcher waits on the ticket and reports the full result as one steer;
 *  a bash timeout travels with the ticket and is enforced daemon-side.
 *  Falls back to the local shell only when the daemon was never in play.
 *  Owns its fallback backend and its per-call state. */
class OffloadedBash implements BashOperations {
	constructor(
		private readonly localBash: BashOperations,
		private readonly tasks: DaemonTasks,
		private readonly policy: Pick<OffloadPolicy, "enabled">,
		private readonly completions: ToolCompletionCalls,
	) {}

	private offloadDisabled(): boolean {
		return !this.policy.enabled();
	}

	exec: BashOperations["exec"] = async (command, cwd, { onData, signal, timeout, env }) => {
		if (this.offloadDisabled()) {
			return this.localBash.exec(command, cwd, { onData, signal, timeout, env });
		}
		if (SLEEP_GUARD.blocks(command)) {
			// A waiting command is a hand-off the agent is trying to bridge
			// itself. Refuse it before the daemon sees it and name the two
			// real continuations: keep calling tools, or block with the
			// task tool.
			onData(Buffer.from(
				`[pi-daemon] refused \`sleep\`: a handed-off command is already ` +
				`daemon-owned, so its result is steered in automatically - keep ` +
				`calling tools instead. To block for a ticket, call ` +
				`daemon_tasks result <id> wait=<seconds> (daemon_tasks list ` +
				`finds the id).\n`));
			return { exitCode: 1 };
		}
		const sessionFile =
			typeof env?.PI_SESSION_FILE === "string" ? env.PI_SESSION_FILE : null;
		let id: string;
		try {
			id = await this.tasks.submit(
				sessionFile, cwd, command, sessionEnvExtra(env), timeout);
		} catch (exc) {
			if (!(exc instanceof DaemonUnavailable) || !exc.ambiguous) {
				// Daemon unreachable (contact never established) or a
				// deterministic refusal: the command never started in
				// the daemon, so local fallback is safe and exclusive.
				return this.localBash.exec(command, cwd, { onData, signal, timeout, env });
			}
			// Ambiguous: the ticket may already be running. Adopt a
			// matching recent ticket instead of re-running locally.
			const adopted = await adoptRecentShellTicket(
				this.tasks, sessionFile, command);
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
			`Block with daemon_tasks result ${id} wait=<seconds>, or keep ` +
			`calling commands.\n`));
		return { exitCode: 0 };
	};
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
	const backend = new OffloadedBash(localBash, tasks, policy, completions);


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
					if (SLEEP_GUARD.blocks(params.command)) {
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
				case "result": {
					const ids = resolveTicketIds(params);
					const blocking = (params.wait ?? 0) > 0;
					if (blocking) tasks.setSessionState("waiting");
					try {
						// A stop before any status was observed owes the
						// caller a plain answer, never a restarted request.
						try {
							const outcome = blocking
								? await runBlockingWait(tasks, ids, {
									mode: "first",
									bound: params.wait ?? 0,
									signal,
									yieldNow: () =>
										Boolean(ctx?.hasPendingMessages?.()),
									feed: streamFeed(ids, onUpdate),
								})
								: await probeAll(tasks, ids);
							return await resultRelease(tasks, ids, outcome);
						} catch (error) {
							if (!(error instanceof WaitCancelled)) throw error;
							return {
								content: [{
									type: "text",
									text: `pi-daemon: the wait for ${ids.join(", ")} ` +
										`ended before ticket status was available; ` +
										`re-call daemon_tasks result when calm.`,
								}],
								details: { ids, statusUnavailable: true },
							};
						}
					} finally {
						if (blocking) tasks.setSessionState("busy");
					}
				}
				case "watch": {
					const ids = resolveTicketIds(params);
					tasks.setSessionState("waiting");
					try {
						try {
							const outcome = await runBlockingWait(tasks, ids, {
								mode: "all",
								bound: Infinity,
								signal,
								yieldNow: () =>
									Boolean(ctx?.hasPendingMessages?.()),
								feed: streamFeed(ids, onUpdate),
							});
							return await watchRelease(tasks, ids, outcome);
						} catch (error) {
							// A stop before any status was observed owes the
							// caller a plain answer, never a restarted request.
							if (!(error instanceof WaitCancelled)) throw error;
							return {
								content: [{
									type: "text",
									text: `pi-daemon: the watch for ${ids.join(", ")} ` +
										`ended before ticket status was available; ` +
										`re-call daemon_tasks result when calm.`,
								}],
								details: { ids, statusUnavailable: true },
							};
						}
					} finally {
						tasks.setSessionState("busy");
					}
				}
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
