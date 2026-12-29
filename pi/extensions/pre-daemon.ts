/**
 * pi-daemon onboarding: the `pre_daemon` catalog tool.
 *
 * The daemon and offload tools are useless to a model that does not know
 * they exist or how they behave, and the surfaces that used to say so
 * (prompt snippets, guidelines, long tool descriptions) bloated every
 * session's prompt. `pre_daemon` now owns that knowledge: one call
 * returns the tool catalog, the conventions, and the feature summary.
 *
 * It is also the gate: until `pre_daemon` has been called in a session,
 * every tool this extension registers is blocked with a reason pointing
 * here — except a tool an extension declares as its own escape (see
 * guards/tool-gate-escapes.ts), and nothing at all while `pre_daemon`
 * itself is not declared to the model: a conversation resumed after a
 * reinstall can keep it inactive, and a gate with no reachable way in only
 * deadlocks. The gated set includes `bash`, which the offload
 * extension only offloads -
 * and therefore only gates - while command offloading is enabled, so a
 * session with offloading disabled keeps its plain local shell. Other
 * extensions' and pi's own tools are never touched. The gate resets on
 * each session start. Tool rows use pi's native collapsed rendering, so
 * the extension blends in; Ctrl+O expands.
 */

import type {
	ExtensionAPI,
	ToolCallEvent,
	ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { OffloadPolicy } from "./settings/offload-policy.ts";
import { DeclaredTool } from "./guards/declared-tool.ts";
import { ToolGateEscapes } from "./guards/tool-gate-escapes.ts";

/** The name of this extension's onboarding tool. */
const TOOL_NAME = "pre_daemon";

/** Owns the `pre_daemon` tool, its first-call gate, and the collapse
 *  default. One instance per extension runtime. */
export class PreDaemonTool {
	/** The tools this extension declares reachable while another
	 *  prerequisite is unmet. */
	static readonly ADMITS = [TOOL_NAME];

	private acknowledged = false;

	/** The tools this extension gates. `bash` is the offload extension's
	 *  override: it is gated only while offloading is enabled, because a
	 *  disabled offload leaves the plain local shell in place. `pre_daemon`
	 *  is the way in and is never gated. */
	private readonly owned = new Set([
		"bash",
		"daemon_tasks",
		"daemon_gc_reap",
		"comms_send",
		"comms_ack",
		"comms_spawn",
		"peers",
		"comms_sessions",
		"comms_reach",
		"comms_input",
		"comms_session_wait",
	]);

	/** The offload policy, asked per decision and never cached. */
	constructor(
		private readonly policy: Pick<OffloadPolicy, "enabled"> = new OffloadPolicy(),
	) {}

	/** Register the tool, the per-session reset, and the gate. */
	register(pi: ExtensionAPI): void {
		const annotations = {
			readOnlyHint: true,
			[ToolGateEscapes.KEY]: {
				version: ToolGateEscapes.VERSION,
				admits: [...PreDaemonTool.ADMITS],
			},
		};
		pi.registerTool({
			name: TOOL_NAME,
			label: TOOL_NAME,
			description:
				"Call this once before using any pi-daemon tool in a " +
				"session. Returns the pi-daemon tool catalog, conventions, " +
				"and feature summary.",
			parameters: Type.Object({}),
			annotations,
			execute: async () => {
				this.acknowledged = true;
				return {
					content: [{ type: "text", text: this.catalog() }],
					details: { tools: [...this.owned, TOOL_NAME] },
				};
			},
		});
		pi.on("session_start", async () => {
			this.beginSession();
		});
		pi.on("tool_call", (event) => this.gate(pi, event));
	}

	/** Model-facing catalog: tools, conventions, and features. */
	catalog(): string {
		return [
			"pre_daemon - pi-daemon catalog (call again any time)",
			"",
			"Tools:",
			"- pre_daemon: this catalog; call once before any daemon/offload tool except daemon_gc_reap and session_name.",
			"- bash: with offloading enabled, every shell command is handed to the daemon immediately as a ticket; the claim succeeds at once and nothing is delivered back automatically.",
			"- daemon_tasks: submit/status/result/watch/cancel/remove/list tickets.",
			"- daemon_gc_reap: reap this hosted session when the daemon requests it; include sessionName when it has no name.",
			"- session_name: name a hosted session no user prompt started; every other tool waits for it.",
			"- comms_send and comms_ack: mail another agent identity on this node (or a peer's), and acknowledge what you were given.",
			"- comms_spawn: start another agent as a daemon-hosted session from a directory and the argv to run there, under an explicit agent id.",
			"- comms_sessions, comms_reach, comms_input and comms_session_wait: list what a node hosts, open or inspect or end one, type into one, and follow one run until it settles.",
			"- pre_delegation: state whether the task is split across spawned agents or kept here; required before implementation tools, and again when the work outgrows it.",
			"- peers: list the peer links this node reaches out over.",
			"",
			"Conventions:",
			"- Delivered agent-comms mail arrives in this session by itself: the daemon's receiver holds the mailbox and wakes you with the message even while you work, and every sent or received message is logged in the conversation as it moves. The receiver is the mailbox's only consumer; there is no model-facing mailbox read.",
			"- An agent-comms message you were given owes an acknowledgement reply FIRST, before anything else: comms_ack answers the sender and records the service acknowledgement. Ordinary tools stay blocked until it completes; declared prerequisite escapes remain reachable.",
			"- Call pre_daemon once per session before daemon_tasks, any comms_* tool, or peers, and before bash when offloading is enabled. When offloading is disabled, bash runs locally without this prerequisite.",
			"- Nothing about a ticket waits for you and nothing is pushed to you: keep working while it runs, and call daemon_tasks result <id> [waitSeconds=<seconds>] when you want the output. Waiting is always your own call.",
			"- A blocking result wait is interruptible and steerable: Escape or a queued message releases it; the ticket keeps running and its result stays fetchable.",
			"- Call daemon_gc_reap only when pi-daemon asks this idle detached session to reap, or when you are deliberately done.",
			"- ssh from this session is for moving files only (scp, sftp, rsync); the remote-work guard refuses a remote shell or remote work.",
			"",
			"Delegation:",
			"- When two or more units can run at the same time, spawn one session per unit with comms_spawn instead of working them in series; give each its own directory, the argv to run there, and the agent id pre_delegation gave it, and name the parent agent id it reports back to.",
			"- Never wait on a worker while another unit can start: start every unit's session in one batch, then keep working - a worker's report arrives as mail, and comms_session_wait is a deliberate call you make only when you have nothing else to run.",
			"- Record that decision with pre_delegation before implementation work; it returns the delegation contract.",
			"- Keep integration, verification, and every write to shared state in the spawning session; a spawned agent works its own directory and reports by mail (comms_send), and never writes memory.",
			"- Follow a worker with comms_session_wait and comms_send: the wait ends on the peer's own run record, and a unit that has not reported is followed up, never assumed finished; its artifacts are read and verified before they are used.",
			"- A peer streams progress as kind: progress with exactly this payload - {\"type\": \"pi-agent-comms-progress\", \"version\": 1, \"text\": \"what it just finished\"} - which reaches a wait watching it without steering that wait; anything else under kind: progress is ordinary mail. Its final report is ordinary mail under kind: report.",
			"- comms_spawn is the daemon's stand-in for the in-session child-agent tool, and the more flexible and independent one: a spawned session has its own conversation, terminal, model and working directory, keeps running after the spawning turn ends, can be messaged again or revived later, and is listed by the sessions tools, while a child run shares its parent's conversation, returns one bounded answer inside that turn, and cannot be reached afterwards.",
			"",
			"Features:",
			"- Hosted sessions run headless in the pi-daemon and survive terminal exit, SSH logout, and reboot; /bg detaches or hands over, pi-rc attach resumes.",
			"- Offloaded commands become daemon-owned tickets that outlive the submitting session and persist in tickets.json.",
			"- Remote-control helpers: pi-rc attach/ls/state, /daemon-reload, /daemon-settings, /daemon-purge.",
			"- If the daemon is unreachable, bash falls back to the local shell transparently (after the acknowledgement, while offloading is enabled).",
		].join("\n");
	}

	/** True only for the tools this extension registers. */
	owns(name: string): boolean {
		return this.owned.has(name);
	}

	/** Reset per-session acknowledgement. */
	private beginSession(): void {
		this.acknowledged = false;
	}

	/** Whether pi offers `pre_daemon` to the model. A resumed transcript that
	 *  recorded it removed keeps it registered but inactive, so it cannot be
	 *  called; an unreadable active set reads as declared. */
	private declared(pi: Pick<ExtensionAPI, "getActiveTools">): boolean {
		return DeclaredTool.offered(pi, TOOL_NAME);
	}

	/** Block this extension's tools until `pre_daemon` has been called;
	 *  never touch any other tool, except one another extension declared
	 *  as its own prerequisite's escape, and block nothing while
	 *  `pre_daemon` is not declared to the model. */
	private gate(
		pi: Pick<ExtensionAPI, "getAllTools" | "getActiveTools">,
		event: ToolCallEvent,
	): ToolCallEventResult | undefined {
		const name = String(event.toolName ?? "");
		if (name === TOOL_NAME) {
			this.acknowledged = true;
			return undefined;
		}
		if (this.acknowledged || !this.owns(name)) return undefined;
		// A disabled offload leaves the plain local shell, which owes nothing
		// to the daemon: it stays ungated and unacknowledged.
		if (name === "bash" && !this.policy.enabled()) return undefined;
		if (ToolGateEscapes.admits(pi, name)) return undefined;
		// Undeclared, pre_daemon cannot be called: gating would only deadlock.
		// Admitting acknowledges nothing, so declaring it closes the gate again.
		if (!this.declared(pi)) return undefined;
		return {
			block: true,
			reason:
				"Call pre_daemon first: it returns the pi-daemon " +
				"tool catalog and conventions. Then retry this call." +
				(name === "bash"
					? " This command was not run locally or submitted to the daemon."
					: ""),
		};
	}
}

export default function (pi: ExtensionAPI) {
	new PreDaemonTool().register(pi);
}
