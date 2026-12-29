/** pi-daemon — the explicit `daemon_tasks` tool: submit, status, result,
 *  watch, cancel, remove and list over the ticket client and waits. */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";

import type { OffloadPolicy } from "../settings/offload-policy.ts";
import { TicketStreamView } from "../tickets/stream-view.ts";
import type { DaemonTasks } from "./daemon-tasks.ts";
import type { SleepGuard } from "./sleep-guard.ts";
import { TicketIds } from "./ticket-ids.ts";
import { TicketResult } from "./ticket-result.ts";
import { TicketWaits } from "./ticket-waits.ts";

export class DaemonTasksTool {
	private readonly waits: TicketWaits;
	private readonly view = new TicketStreamView();

	constructor(
		private readonly tasks: DaemonTasks,
		private readonly policy: Pick<OffloadPolicy, "enabled">,
		private readonly guard: SleepGuard,
	) {
		this.waits = new TicketWaits(tasks);
	}

	register(pi: ExtensionAPI): void {
		pi.registerTool({
			name: "daemon_tasks",
			label: "daemon tasks",
			description:
				"Manage pi-daemon tickets (submit, status, result, watch, " +
				"cancel, remove, list). Call pre_daemon for the " +
				"catalog and conventions.",
			promptGuidelines: [
				"Prefer daemon_tasks submit for builds, test suites, downloads " +
					"and other long-running commands: you keep working immediately " +
					"and the result waits for you daemon-side. Nothing is pushed to " +
					"you - call daemon_tasks result <id> waitSeconds=<seconds> when " +
					"you need the output (the wait is interruptible and steerable; " +
					"the ticket keeps running). While a ticket runs, keep working " +
					"instead of waiting on it.",
				"A command whose point is to wait - a `sleep` or a polling " +
					"loop - is refused for submit too: submit real work and call " +
					"`daemon_tasks result <id> waitSeconds=<seconds>` when you need " +
					"the output.",
			],
			parameters: Type.Object({
				action: StringEnum(["submit", "status", "result", "watch", "cancel", "remove", "list"] as const),
				command: Type.Optional(Type.String({ description: "Shell command (submit)" })),
				cwd: Type.Optional(Type.String({ description: "Working directory (submit; default session cwd)" })),
				timeoutSeconds: Type.Optional(Type.Integer({ minimum: 0, description: "Daemon-side timeout in whole seconds (submit)" })),
				id: Type.Optional(Type.String({ description: "Ticket id (status/result/watch/cancel)" })),
				ids: Type.Optional(Type.Array(Type.String(), {
					maxItems: TicketIds.MAX,
					description: "Ticket ids for a multi-ticket result/watch (up to 8; ids wins over id)",
				})),
				waitSeconds: Type.Optional(Type.Integer({ minimum: 0, description: "Whole seconds to actively wait for result (result; default 0) — waiting is always your own call" })),
			}),
			execute: async (toolCallId, params, signal, onUpdate, ctx) =>
				this.execute(toolCallId, params, signal, onUpdate, ctx),
			renderResult: (result, options, theme, context) =>
				this.view.render(result, options, theme, context),
		});
	}

	private async execute(
		toolCallId: string,
		params: any,
		signal: AbortSignal | undefined,
		onUpdate: any,
		ctx: any,
	): Promise<any> {
		if (!this.policy.enabled()) {
			throw new Error("Command offloading is disabled (PI_OFFLOAD=off or piDaemon.offload.enabled=false)");
		}
		const sessionFile = ctx?.sessionManager?.getSessionFile?.() ?? null;
		switch (params.action) {
			case "submit":
				return this.submit(params, sessionFile, ctx);
			case "status":
				return this.status(params);
			case "result":
				return await this.waits.result(params, {
					toolCallId,
					signal,
					onUpdate,
					yieldNow: () => Boolean(ctx?.hasPendingMessages?.()),
				});
			case "watch":
				return await this.waits.watch(params, {
					toolCallId,
					signal,
					onUpdate,
					yieldNow: () => Boolean(ctx?.hasPendingMessages?.()),
				});
			case "cancel":
				return this.cancel(params);
			case "remove":
				return this.remove(params);
			case "list":
				return this.list(sessionFile);
		}
		throw new Error(`unknown action: ${String(params.action)}`);
	}

	private async submit(params: any, sessionFile: string | null,
		ctx: any): Promise<any> {
		if (!params.command) {
			throw new Error("submit needs a command");
		}
		if (this.guard.blocks(params.command)) {
			throw new Error(
				"[pi-daemon] refused `sleep` in daemon_tasks submit: " +
				"a ticket whose point is to wait has no work for the " +
				"daemon to own - submit real work and call " +
				"daemon_tasks result <id> waitSeconds=<seconds> when you " +
				"need the output.",
			);
		}
		const id = await this.tasks.submit(
			sessionFile,
			params.cwd || ctx?.cwd || process.cwd(),
			params.command,
			{},
			params.timeoutSeconds,
		);
		return {
			content: [{
				type: "text",
				text: `ticket ${id} queued: ${params.command}\n` +
					`Not delivered automatically: keep working, and call daemon_tasks ` +
					`result ${id} waitSeconds=<seconds> when you want the output.`,
			}],
			details: { ticketId: id },
		};
	}

	private async status(params: any): Promise<any> {
		if (!params.id) throw new Error("status needs a ticket id");
		const ticket = await this.tasks.status(params.id);
		return {
			content: [{ type: "text", text: TicketResult.format(ticket, "") }],
			details: { ticket },
		};
	}

	private async cancel(params: any): Promise<any> {
		if (!params.id) throw new Error("cancel needs a ticket id");
		const ticket = await this.tasks.cancel(params.id);
		return {
			content: [{
				type: "text",
				text: `ticket ${ticket.id} ${ticket.status}` +
					(ticket.error ? ` (${ticket.error})` : ""),
			}],
			details: { ticket },
		};
	}

	private async remove(params: any): Promise<any> {
		if (!params.id) throw new Error("remove needs a ticket id");
		await this.tasks.client.remove(params.id);
		return {
			content: [{ type: "text", text: `ticket ${params.id} removed` }],
			details: undefined,
		};
	}

	private async list(sessionFile: string | null): Promise<any> {
		const tickets = await this.tasks.list(sessionFile);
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
