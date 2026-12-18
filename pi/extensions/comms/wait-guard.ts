/**
 * pi-daemon — refuses a shell command that waits over agent-comms.
 *
 * Blocking on agent-comms is `comms_session_wait`'s job alone: it yields
 * to a queued message, honours an abort, and records which call is
 * holding. Mail needs no wait at all — the receiver holds this session's
 * mailbox and steers every message in. So `pi-comms wait` (the receiver's
 * own hold) and `pi-comms session wait` (the tool's own transport) are
 * refused wherever a model can hand over shell text: bash, powershell,
 * and daemon_tasks submit. The receiver and the tool run the CLI through
 * CommsCli, never through a tool call, so their holds are untouched.
 *
 * A guard, not a sandbox: a script written first, an interpreter that
 * opens the socket itself, or eval of a variable is not seen.
 */

import type {
	ExtensionAPI,
	ToolCallEvent,
	ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";

import {
	CommandPositionParser,
	type ShellCommand,
} from "../guards/shell/command-position.ts";
import { ShellInvocation } from "../guards/shell/invocation.ts";
import { ShellScanner } from "../guards/shell/scanner.ts";

type Work = { kind: "script" | "command"; text: string; depth: number };

export class CommsWaitGuard {
	static readonly MAX_DEPTH = 4;
	static readonly CLI = "pi-comms";
	static readonly PYTHON = /^python(\d+(\.\d+)*)?$/;
	/** Python options that take the next word as their value. */
	static readonly PYTHON_VALUED: ReadonlySet<string> = new Set(["-W", "-X"]);
	/** pi-comms global options that take the next word as their value;
	 *  argparse also accepts any unambiguous prefix of each. */
	static readonly VALUED: readonly string[] = [
		"--agent", "--endpoint", "--socket-timeout-seconds", "--format", "--at",
	];
	static readonly REASON =
		"[pi-daemon] refused a comms wait in the shell: waiting over " +
		"agent-comms goes through comms_session_wait only. Mail you are sent " +
		"is held and steered in automatically by this session's receiver - " +
		"keep working. To follow another session's run, call " +
		"comms_session_wait name=<session> [node=<node>] [cursor=<cursor>]. " +
		"Not run locally or submitted to the daemon.";

	constructor(
		private readonly scanner: ShellScanner = new ShellScanner(),
		private readonly commands: CommandPositionParser =
			new CommandPositionParser(),
		private readonly shells: ShellInvocation = new ShellInvocation(),
	) {}

	register(pi: ExtensionAPI): void {
		pi.on("tool_call", (event) => this.gate(event));
	}

	gate(event: ToolCallEvent): ToolCallEventResult | undefined {
		const command = CommsWaitGuard.commandOf(event);
		if (command === undefined || !this.blocks(command)) return undefined;
		return { block: true, reason: CommsWaitGuard.REASON };
	}

	/** True when any command position, nested shells and substitutions
	 *  included, is a pi-comms wait. */
	blocks(command: string): boolean {
		const stack: Work[] = [{ kind: "script", text: command, depth: 0 }];
		for (let work = stack.pop(); work !== undefined; work = stack.pop()) {
			if (work.kind === "script") {
				if (work.depth > CommsWaitGuard.MAX_DEPTH) continue;
				const { segments, nested } = this.scanner.scan(work.text);
				const depth = work.depth + 1;
				for (let at = segments.length - 1; at >= 0; at--)
					stack.push({ kind: "command", text: segments[at], depth });
				for (let at = nested.length - 1; at >= 0; at--)
					stack.push({ kind: "script", text: nested[at], depth });
				continue;
			}
			const position = this.commands.resolve(work.text);
			if (position === undefined) continue;
			if (ShellInvocation.SHELL_NAMES.has(position.name)) {
				const script = this.shells.script(position);
				if (script !== undefined)
					stack.push({ kind: "script", text: script, depth: work.depth });
				continue;
			}
			if (this.waits(position)) return true;
		}
		return false;
	}

	/** `pi-comms … wait` or `pi-comms … session wait`, run directly or as
	 *  `python3 [opts] …/pi-comms …`. */
	private waits({ name, args }: ShellCommand): boolean {
		let argv = args;
		if (CommsWaitGuard.PYTHON.test(name)) {
			let at = 0;
			while (at < args.length && args[at].startsWith("-")) {
				if (args[at] === "-m" || args[at] === "-c") return false;
				at += CommsWaitGuard.PYTHON_VALUED.has(args[at]) ? 2 : 1;
			}
			if (at >= args.length ||
				this.commands.basename(args[at]) !== CommsWaitGuard.CLI) return false;
			argv = args.slice(at + 1);
		} else if (name !== CommsWaitGuard.CLI) {
			return false;
		}
		const [verb, action] = CommsWaitGuard.positionals(argv);
		return verb === "wait" || (verb === "session" && action === "wait");
	}

	/** The command word and the one after it, global options and their
	 *  values skipped. Only the first two positionals decide. */
	private static positionals(argv: string[]): string[] {
		const out: string[] = [];
		for (let at = 0; at < argv.length && out.length < 2; at++) {
			const word = argv[at].replace(/\u0001/g, "");
			if (out.length === 0 && word.length > 2 && word.startsWith("--") &&
				!word.includes("=") &&
				CommsWaitGuard.VALUED.some((option) => option.startsWith(word))) {
				at += 1;
				continue;
			}
			if (word.startsWith("-")) continue;
			out.push(word);
		}
		return out;
	}

	/** The shell text a tool call would run, or undefined. */
	private static commandOf(event: ToolCallEvent): string | undefined {
		const input = (event.input ?? {}) as Record<string, unknown>;
		const shell = event.toolName === "bash" || event.toolName === "powershell";
		const submit = event.toolName === "daemon_tasks" && input.action === "submit";
		if (!shell && !submit) return undefined;
		const command = input.command;
		return typeof command === "string" && command.trim() !== ""
			? command : undefined;
	}
}
