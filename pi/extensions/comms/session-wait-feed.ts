/**
 * pi-daemon — the bounded snapshot one session wait streams.
 *
 * Owns what a `comms_session_wait` call shows while it holds: the state each
 * observation published, the tool that state names, and the progress lines
 * its peer sent. Lines are bounded as they arrive, so a long hold costs no
 * more than a short one, and `publish` hands the newest of them to the tool's
 * update callback only when the text changed; the final tool result replaces
 * that text with what the wait concluded.
 *
 * An activity line names one invocation of the run the wait follows. A page
 * that describes another run - the successor a settled target left behind, a
 * name that changed hands, a record older than the cursor - supplies no
 * activity, so the stream can never report a stranger's command.
 */

import { BoundedText } from "../shared/bounded-text.ts";
import type { CommsProgressNotice } from "./progress-protocol.ts";
import type {
	CommsSessionCursor,
	SessionActivity,
	SessionObservation,
	SessionWaitResult,
} from "./protocol.ts";

/** How much one hold keeps and shows, resolved from the settings. */
export interface WaitFeedLimits {
	/** The most characters one line keeps. */
	lineChars: number;
	/** Lines the tail streams: pi's collapsed preview, so the live tail is
	 *  never hidden behind an expand hint. */
	liveLines: number;
	/** Lines one hold keeps at all: enough to read back what it saw,
	 *  bounded so a long hold cannot grow. */
	historyLines: number;
}

/** The identity of the run a wait follows, once it is known. */
interface WaitIdentity {
	nodeId: string;
	name: string;
	generation: string;
	targetRun: number;
}

export class SessionWaitFeed {
	private readonly lines: string[] = [];
	private readonly candidates: CommsProgressNotice[] = [];
	private latest: SessionObservation | undefined;
	private identity: WaitIdentity | undefined;
	private published = "";
	private closed = false;

	constructor(
		private readonly name: string,
		private readonly deliver: (text: string) => void,
		private readonly peer: string,
		private readonly limits: WaitFeedLimits,
		private readonly startedAt = performance.now(),
		private readonly initialNodeId?: string,
		private readonly initialCursor?: CommsSessionCursor,
	) {
		if (initialCursor !== undefined) {
			this.identity = SessionWaitFeed.identity(initialCursor);
		}
	}

	/** Add one observation: its state and activity, when they are news. The
	 *  first one names the serving node, so the progress held until now is
	 *  filtered against it. */
	observe(page: SessionObservation): boolean {
		// A page bound to another run tells this wait nothing - not even a
		// state line - so it is dropped whole and reported as not taken.
		if (!this.ownPage(page)) return false;
		const before = this.latest;
		const previous = this.activityOf(before);
		const first = before === undefined;
		this.latest = page;
		if (this.identity === undefined && page.cursor !== undefined) {
			this.identity = SessionWaitFeed.identity(page.cursor);
		}
		if (first) {
			for (const notice of this.candidates.splice(0)) {
				if (this.accepts(notice)) this.push(notice.text);
			}
		}
		if (page.state === undefined) return true;
		const current = this.activityOf(page);
		if (current !== undefined) {
			if (previous?.id !== current.id || before?.state !== page.state) {
				this.push(SessionWaitFeed.activityLine(page.state, current));
			}
			return true;
		}
		if (page.state !== before?.state || previous !== undefined) {
			this.push(`${page.state}${page.origin ? ` (${page.origin})` : ""}`);
		}
		return true;
	}

	/** Whether a page describes the run this wait follows. A page whose own
	 *  node disagrees with its cursor, or a cursor that names another run at
	 *  this name, is another run's evidence. */
	private ownPage(page: SessionObservation): boolean {
		const cursor = page.cursor;
		if (cursor === undefined) {
			// Without a cursor a page proves nothing about a run already
			// bound: it may only start a wait, and only on its own node.
			return this.identity === undefined &&
				(this.initialNodeId === undefined ||
					page.nodeId === undefined ||
					page.nodeId === this.initialNodeId);
		}
		if (page.nodeId !== undefined && page.nodeId !== cursor.nodeId) {
			return false;
		}
		return this.ownRun(page);
	}

	/** Whether one progress line names the peer this wait follows. The node
	 *  comes from the first observation, or from the cursor a continuation
	 *  was given, so a remote alias is filtered by its canonical node rather
	 *  than the alias. */
	accepts(notice: CommsProgressNotice): boolean {
		if (notice.from.agentId !== this.peer) return false;
		const node = this.nodeId;
		return !notice.from.nodeId || !node || notice.from.nodeId === node;
	}

	/** Add one progress line the peer sent. Without a node to check it
	 *  against, the line waits as one of a bounded set of candidates: an
	 *  unverified line is never shown. */
	notice(notice: CommsProgressNotice): void {
		if (!this.nodeId) {
			this.candidates.push(notice);
			if (this.candidates.length > this.limits.liveLines) {
				this.candidates.shift();
			}
			return;
		}
		if (this.accepts(notice)) this.push(notice.text);
	}

	/** The state the run last published, as the result names it. */
	get state(): string | undefined {
		return this.latest?.state;
	}

	/** Whether the run the wait follows had started when it last looked. */
	get started(): boolean {
		return Boolean(this.latest?.started);
	}

	/** The cursor the wait can be continued from. */
	get cursor(): CommsSessionCursor | undefined {
		return this.latest?.cursor;
	}

	/** The node that answered, as the remote-node filter needs it. */
	get nodeId(): string | undefined {
		return this.latest?.nodeId ?? this.initialNodeId;
	}

	/** Deliver the newest lines, once, when they changed. */
	publish(): void {
		if (this.closed) return;
		const text = [
			this.header(),
			...this.lines.slice(-this.limits.liveLines),
		].join("\n");
		if (text === this.published) return;
		this.published = text;
		try {
			this.deliver(text);
		} catch {
			// The host callback must never break the wait.
		}
	}

	/** The final result: what ended the wait, the run's state, and the
	 *  cursor a caller continues from. The verdict and the cursor are what
	 *  a caller acts on, so they are reserved first and only the history
	 *  between them is trimmed to fit. */
	result(result: SessionWaitResult, maxChars: number): string {
		const head = `${result.name} ${result.status} after ` +
			`${Math.round(result.waitedMs / 1000)}s.`;
		const tail = SessionWaitFeed.sentence(result);
		const trailer = result.cursor
			? [`cursor: ${JSON.stringify(result.cursor)}`] : [];
		const fixed = [head, tail, ...trailer].join("\n").length;
		const budget = Math.max(0, maxChars - fixed - 1);
		const body: string[] = [];
		let used = 0;
		for (const line of this.lines.slice(-this.limits.liveLines).reverse()) {
			if (used + line.length + 1 > budget) break;
			body.unshift(line);
			used += line.length + 1;
		}
		const text = [head, ...body, tail, ...trailer].join("\n");
		return BoundedText.within(text, maxChars, "\n… truncated");
	}

	/** Stop publishing; later lines are dropped. */
	close(): void {
		this.closed = true;
	}

	/** The replaceable status line: who, what state, what it runs, how long
	 *  this wait has held. */
	private header(): string {
		const state = this.latest?.state ?? "unknown";
		const activity = this.activity();
		const shown = activity === undefined ? undefined
			: BoundedText.within(
				`${activity.tool}${activity.detail ? ` ${activity.detail}` : ""}`,
				this.limits.lineChars, "…");
		const parts = [this.name, state];
		if (shown !== undefined) parts.push(shown);
		parts.push(`${this.age()}s`);
		return parts.join(" · ");
	}

	/** The activity the record names now, when it is this run's. */
	private activity(): SessionActivity | undefined {
		return this.activityOf(this.latest);
	}

	/** The activity one page carries, when it belongs to the run the wait
	 *  follows. */
	private activityOf(page: SessionObservation | undefined): SessionActivity | undefined {
		if (page === undefined) return undefined;
		const activity = page.activity;
		if (activity === undefined || !this.ownRun(page)) return undefined;
		if (page.state !== "busy" && page.state !== "waiting") return undefined;
		if (page.outcome !== undefined) return undefined;
		if (page.status !== "ok" && page.status !== "timed-out") return undefined;
		const cursor = page.cursor;
		if (cursor === undefined) return undefined;
		if (cursor.run !== cursor.targetRun) return undefined;
		if (activity.run !== cursor.targetRun) return undefined;
		return activity;
	}

	/** Whether one page describes the run this wait follows. */
	private ownRun(page: SessionObservation): boolean {
		const cursor = page.cursor;
		if (cursor === undefined) return true;
		const identity = this.identity;
		if (identity === undefined) return true;
		return (page.nodeId === undefined ||
				page.nodeId === identity.nodeId) &&
			cursor.nodeId === identity.nodeId &&
			cursor.name === identity.name &&
			cursor.generation === identity.generation &&
			cursor.targetRun === identity.targetRun;
	}

	/** Keep one line, clipped, inside the bounded window. */
	private push(line: string): void {
		this.lines.push(BoundedText.within(
			line.replace(/\s+/g, " ").trim(), this.limits.lineChars, "…"));
		while (this.lines.length > this.limits.historyLines) this.lines.shift();
	}

	private age(): number {
		return Math.round((performance.now() - this.startedAt) / 1000);
	}

	/** One activity line: the state it is seen in, then what it runs. */
	private static activityLine(
		state: string,
		activity: SessionActivity,
	): string {
		const detail = activity.detail ? ` ${activity.detail}` : "";
		return `${state} · ${activity.tool}${detail}`;
	}

	/** The run identity one cursor names. */
	private static identity(cursor: CommsSessionCursor): WaitIdentity {
		return {
			nodeId: cursor.nodeId,
			name: cursor.name,
			generation: cursor.generation,
			targetRun: cursor.targetRun,
		};
	}

	/** What the result line says about the state the run ended in. */
	private static sentence(result: SessionWaitResult): string {
		if (result.status === "timed-out") {
			if (result.reason === "not-started") {
				return "The run had not started; the peer is still idle.";
			}
			return `The wait bound passed. The run is ` +
				`${result.state ?? "unknown"}.`;
		}
		if (result.status === "detached") {
			return result.reason === "steer"
				? "A queued message ended the wait; read it, then continue " +
					"from the cursor."
				: "The caller aborted; nothing was taken from the run.";
		}
		if (result.status === "ended") {
			return `The run ended: ${result.reason ?? "unknown"}` +
				(result.verdict ? ` (${result.verdict})` : "") + ".";
		}
		if (result.status === "cursor-expired") {
			return "The requested run's completion is no longer retained. " +
				"Its outcome is unknown.";
		}
		if (result.status === "aborted") {
			return "The observed run was aborted.";
		}
		return "The observed run settled. No worker report is implied; " +
			"its own message is the report.";
	}
}
