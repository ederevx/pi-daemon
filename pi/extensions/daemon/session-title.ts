/**
 * pi-daemon — the title a promptless hosted session owes.
 *
 * pi's /resume lists a conversation by its name, else its first user text,
 * else "(no messages)". A session woken only by custom messages has neither,
 * so every other tool is blocked until the agent names it. Unlike the other
 * gates this one admits no declared escape: comms_ack alone would let a woken
 * session finish unnamed, and its own way in is an escape they all admit.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { DeclaredTool } from "../guards/declared-tool.ts";
import { ToolGateEscapes } from "../guards/tool-gate-escapes.ts";
import { SessionName } from "../sessions/session-name.ts";

export class SessionTitle {
	static readonly TOOL = "session_name";
	/** The tools that can supply the name. */
	private static readonly WAYS_IN = new Set([
		SessionTitle.TOOL, "daemon_gc_reap",
	]);
	private static readonly PROVISIONAL = " (unnamed)";
	private static readonly LIMIT = 80;
	private static readonly PLACEHOLDER =
		/^\W*(no messages|unnamed|untitled|session|none|n\/a)\W*$/i;

	constructor(private readonly pi: ExtensionAPI) {}

	register(): void {
		this.pi.registerTool({
			name: SessionTitle.TOOL,
			label: "session name",
			description:
				"Name this session for pi's /resume list. Required before any " +
				"other tool in a hosted session that no user prompt started.",
			parameters: Type.Object({
				name: Type.String({
					description: "What this session is about, in 3 to 8 words.",
				}),
			}),
			annotations: {
				readOnlyHint: false,
				[ToolGateEscapes.KEY]: {
					version: ToolGateEscapes.VERSION,
					admits: [SessionTitle.TOOL],
				},
			},
			execute: async (_id, params, _signal, _onUpdate, ctx) => {
				if (!this.owes(ctx)) {
					return this.reply("this session already has a name or a " +
						"user prompt; nothing was changed");
				}
				const refusal = this.apply((params as { name?: unknown }).name);
				return refusal === undefined
					? this.reply(`session named "${this.pi.getSessionName()}"`)
					: { ...this.reply(refusal), isError: true };
			},
		});
		this.pi.on("before_agent_start", async (event, ctx) =>
			this.begin(event, ctx));
		this.pi.on("tool_call", (event, ctx) => {
			const name = String(event.toolName ?? "");
			if (SessionTitle.WAYS_IN.has(name) || !this.owes(ctx)) return undefined;
			// A gate whose way in is not offered only deadlocks.
			if (!DeclaredTool.offered(this.pi, SessionTitle.TOOL)) return undefined;
			return {
				block: true,
				reason: "This session has no name and no user prompt. Call " +
					`${SessionTitle.TOOL} { name: "<what this session is about>" } ` +
					"first, then retry this call.",
			};
		});
	}

	/** Whether /resume would list this conversation as "(no messages)". */
	owes(ctx: any): boolean {
		if (!this.hosted()) return false;
		try {
			if (!ctx?.sessionManager?.getSessionFile?.()) return false;
			const name = this.pi.getSessionName();
			if (name && !this.provisional(name)) return false;
			return this.prompted(ctx) === false;
		} catch {
			return false;
		}
	}

	/** Set the name, or return why it cannot serve. */
	apply(raw: unknown): string | undefined {
		const name = (typeof raw === "string" ? raw : "")
			.replace(/[\x00-\x1f\x7f\s]+/g, " ").trim()
			.slice(0, SessionTitle.LIMIT).trim();
		const hosted = this.hosted();
		if (!name || SessionTitle.PLACEHOLDER.test(name)
			|| this.provisional(name)
			|| name === hosted || name === SessionName.alternate(hosted)) {
			return "that does not name the session: give a short description " +
				"of its work, not a placeholder or its hosted name";
		}
		this.pi.setSessionName(name);
		return undefined;
	}

	/** Before a run: hold a provisional name while one is owed, and drop it
	 *  once a user prompt can title the conversation. */
	private begin(event: any, ctx: any) {
		if (!this.hosted()) return undefined;
		const prompt = event?.messageType !== "custom"
			&& String(event?.prompt ?? "").trim() !== "";
		if (prompt || !this.owes(ctx)) {
			const held = this.pi.getSessionName();
			if (held && this.provisional(held)
				&& (prompt || this.prompted(ctx) === true)) {
				this.pi.setSessionName("");
			}
			return undefined;
		}
		if (!this.pi.getSessionName()) {
			this.pi.setSessionName(this.hosted() + SessionTitle.PROVISIONAL);
		}
		// The reap offer asks for the name in its own single call.
		if (event?.message?.customType === "daemon-gc-reap") return undefined;
		return {
			message: {
				customType: "daemon-session-name",
				display: true,
				details: undefined,
				content: "pi-daemon: no user prompt started this session, so it " +
					`has no name. Call ${SessionTitle.TOOL} first with a short ` +
					"description of its work; every other tool is blocked until then.",
			},
		};
	}

	/** Whether any user text exists; undefined when entries are unreadable. */
	private prompted(ctx: any): boolean | undefined {
		try {
			const entries = ctx?.sessionManager?.getEntries?.();
			if (!Array.isArray(entries)) return undefined;
			return entries.some((entry: any) => entry?.type === "message"
				&& entry.message?.role === "user"
				&& SessionTitle.hasText(entry.message.content));
		} catch {
			return undefined;
		}
	}

	private static hasText(content: unknown): boolean {
		if (typeof content === "string") return content !== "";
		return Array.isArray(content) && content.some((block: any) =>
			block?.type === "text" && Boolean(block.text));
	}

	private provisional(name: string): boolean {
		return name.endsWith(SessionTitle.PROVISIONAL);
	}

	private hosted(): string {
		return process.env.PI_HOSTED_SESSION ?? "";
	}

	private reply(text: string) {
		return { content: [{ type: "text" as const, text }], details: undefined };
	}
}
