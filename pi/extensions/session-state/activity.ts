/**
 * pi-daemon — the tool activity one hosted session publishes.
 *
 * Owns what a `busy` or `waiting` session is running: which invocations are
 * in flight, which one the record names, and how its argument reads. The
 * publication itself belongs to the publisher; this class only says what the
 * current activity is and when it changed, so a burst of short calls costs
 * one publication instead of one per call.
 *
 * The description is deliberately narrow. A record is visible to whoever may
 * observe the session, including a linked peer, so only a selected argument of
 * a known tool is ever named, shell source is suppressed rather than
 * sanitized, and the whole detail is clipped to the configured length.
 */

import { BoundedText } from "../shared/bounded-text.ts";

/** One invocation, as a publication names it. */
export interface PublishedActivity {
	/** Distinguishes two invocations of the same command. */
	id: number;
	/** The invoked tool's name. */
	tool: string;
	/** The selected argument, already clipped, when one is shown. */
	detail?: string;
}

/** How activity is described and sampled, resolved from the settings. */
export interface ActivityOptions {
	/** The most characters one detail keeps. */
	previewChars: number;
	/** How often a change may be published. */
	intervalMs: number;
	/** Whether a selected argument is described at all. */
	arguments: boolean;
}

/** One invocation this session has begun and not yet finalized. */
interface ActiveCall {
	callId: string;
	activity: PublishedActivity;
	waiting: boolean;
}

export class RunActivity {
	/** The tool whose argument names the call, and the field it lives in. */
	private static readonly ARGUMENTS: ReadonlyArray<[string, string]> = [
		["bash", "command"],
		["read", "path"],
		["edit", "path"],
		["write", "path"],
		["ls", "path"],
		["grep", "path"],
		["find", "path"],
		["comms_session_wait", "name"],
		["comms_input", "name"],
		["comms_reach", "name"],
	];

	/** A shell word that suggests a value the record must not carry. */
	private static readonly SHELL_SECRETS = [
		"password", "passwd", "secret", "token", "api-key", "apikey",
		"auth", "bearer", "credential", "private-key", "-----begin",
	];

	/** A shell argument that carries a credential: an option that names
	 *  one, or user information inside a URL. */
	private static readonly SHELL_CREDENTIALS =
		/(?:^|\s)(?:-u\S*|--(?:user|password|token|auth|api-key)(?:=|\s))|\/\/[^\s\/@]+@/i;

	/** A shell interpreter asked to run a program string. Its text is
	 *  source, so whatever it means never reaches the preview. */
	private static readonly SHELL_PROGRAM =
		/(?:^|[\s;&|])(?:\/[\w./-]+\/)?(?:ba|da|k|z)?sh\s+-[a-zA-Z]*c\b/;

	/** Calls in the order they began; the last one is the current one
	 *  unless a blocking one is newer. */
	private readonly calls: ActiveCall[] = [];
	private timer: ReturnType<typeof setTimeout> | undefined;
	private emitted: PublishedActivity | undefined;
	private inFlight = false;
	private retryPending = false;
	private closed = false;

	constructor(
		private readonly options: ActivityOptions,
		private readonly nextId: () => number,
		private readonly emit:
			(activity: PublishedActivity | undefined) => Promise<boolean>,
	) {}

	/** One invocation begins: it becomes the activity this session names. */
	begin(callId: string, tool: string, input: unknown): void {
		if (this.closed) return;
		this.end(callId);
		this.calls.push({
			callId,
			activity: {
				id: this.nextId(),
				tool,
				detail: RunActivity.detail(tool, input, this.options),
			},
			waiting: false,
		});
		this.arm();
	}

	/** One invocation ends, whether it ran, was blocked or was aborted. */
	end(callId: string): void {
		const index = this.calls.findIndex((call) => call.callId === callId);
		if (index < 0) return;
		this.calls.splice(index, 1);
		this.arm();
	}

	/** One invocation is blocked waiting on another agent or a ticket. */
	waiting(callId: string | undefined, value: boolean): void {
		const call = this.calls.find((item) => item.callId === callId);
		if (call === undefined || call.waiting === value) return;
		call.waiting = value;
		this.arm();
	}

	/** The invocation the record names now, if any. A blocked one is what
	 *  the session is waiting on, so it outranks a newer sibling. */
	current(): PublishedActivity | undefined {
		const blocked = this.calls.filter((call) => call.waiting);
		const showing = blocked.length ? blocked : this.calls;
		return showing[showing.length - 1]?.activity;
	}

	/** Whether any invocation is blocked, so the state reads `waiting`. */
	blocked(): boolean {
		return this.calls.some((call) => call.waiting);
	}

	/** Drop every call: a run ends or a turn begins with no activity. */
	reset(): void {
		this.calls.length = 0;
		this.emitted = undefined;
		this.retryPending = false;
		this.clearTimer();
	}

	/** Stop for good: no later call may publish through this runtime. */
	close(): void {
		this.closed = true;
		this.calls.length = 0;
		this.retryPending = false;
		this.clearTimer();
	}

	/** Arm the one sampling timer; a burst inside the interval publishes
	 *  only what is current when it fires. */
	private arm(): void {
		if (this.closed || this.timer !== undefined) return;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.sample();
		}, Math.max(0, this.options.intervalMs));
		this.timer.unref?.();
	}

	/** Publish the current activity, once, if it differs from the last.
	 *  The tracker names an invocation as shown only when the publication
	 *  was accepted, so a refused or failed launch is retried rather than
	 *  leaving a command the observer never received. */
	private sample(): void {
		if (this.closed || this.inFlight) return;
		const activity = this.current();
		if (activity?.id === this.emitted?.id) return;
		this.inFlight = true;
		const pending = this.emitSafely(activity);
		void pending.then((accepted) => {
			this.inFlight = false;
			if (this.closed) return;
			const owed = this.retryPending;
			this.retryPending = false;
			if (accepted) this.emitted = activity;
			// A request that arrived while this launch was out is honoured
			// here, so the interval cannot swallow the only chance to send.
			if ((this.current()?.id ?? undefined) !==
					(activity?.id ?? undefined) || (owed && !accepted)) {
				this.arm();
			}
		});
	}

	/** One publication, with a host that throws treated as a refusal. */
	private async emitSafely(
		activity: PublishedActivity | undefined,
	): Promise<boolean> {
		try {
			return await this.emit(activity);
		} catch {
			// A host that throws must never break the run it describes.
			return false;
		}
	}

	/** Try the current invocation again once a fence is available. */
	retry(): void {
		if (this.closed) return;
		if (this.current()?.id === this.emitted?.id) return;
		if (this.inFlight) {
			this.retryPending = true;
			return;
		}
		this.arm();
	}

	private clearTimer(): void {
		if (this.timer !== undefined) clearTimeout(this.timer);
		this.timer = undefined;
	}

	/** The argument this tool's call is named by, if it may be shown. */
	private static detail(tool: string, input: unknown, options: ActivityOptions): string | undefined {
		if (!options.arguments || input === null || typeof input !== "object") {
			return undefined;
		}
		const fields = input as Record<string, unknown>;
		const raw = RunActivity.selected(tool, fields);
		if (raw === undefined) return undefined;
		// A program body is source, not a command line: it is never shown.
		if (tool === "bash" &&
			(raw.includes("\n") || RunActivity.unsafeShell(raw))) {
			return undefined;
		}
		const single = RunActivity.singleLine(raw);
		if (!single) return undefined;
		return BoundedText.within(single, options.previewChars, "…");
	}

	/** The raw argument this tool names itself by. */
	private static selected(tool: string, fields: Record<string, unknown>): string | undefined {
		if (tool === "daemon_tasks") {
			const action = fields.action;
			const id = fields.id;
			const parts = [action, id].filter((part) => typeof part === "string" && part);
			return parts.length ? parts.join(" ") : undefined;
		}
		const field = RunActivity.ARGUMENTS.find(([name]) => name === tool)?.[1];
		const value = field === undefined ? undefined : fields[field];
		return typeof value === "string" ? value : undefined;
	}

	/** One line, without control or terminal-escape bytes. */
	private static singleLine(text: string): string {
		const stripped = text
			// eslint-disable-next-line no-control-regex
			.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
			// eslint-disable-next-line no-control-regex
			.replace(/[\u0000-\u001f\u007f]/g, " ")
			.replace(/\s+/g, " ")
			.trim();
		return stripped;
	}

	/** Whether a shell command's source is too likely to carry a value the
	 *  record must not: an expansion, a program body, an assignment, a
	 *  heredoc or a named secret. */
	private static unsafeShell(command: string): boolean {
		if (RunActivity.SHELL_PROGRAM.test(command)) return true;
		if (/<<-?\s*["']?\w/.test(command)) return true;
		if (/(^|\s)\w+=\S/.test(command)) return true;
		// Command and process substitution run text the preview cannot read.
		if (/[`]|\$\(|\$\{|<\(|>\(/.test(command)) return true;
		// A shell program's body is source, not the command line it names.
		const program =
			/(^|[;&|]\s*)(eval|exec|source|while|until|for|if|case|function)\b/;
		if (program.test(command)) return true;
		const lowered = command.toLowerCase();
		return RunActivity.SHELL_CREDENTIALS.test(command) ||
			RunActivity.SHELL_SECRETS.some((word) => lowered.includes(word));
	}
}
