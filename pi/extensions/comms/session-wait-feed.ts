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
	generation: string;
	targetRun: number;
}

export class SessionWaitFeed {
	/** The shipped limits, used when a caller configures none. */
	static readonly LIMITS: WaitFeedLimits = {
		lineChars: 200,
		liveLines: 9,
		historyLines: 40,
	};

	/** Lines held while the serving node is still unknown. */
	private static readonly CANDIDATE_LINES = 9;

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
		private readonly startedAt = performance.now(),
		private readonly initialNodeId?: string,
		private readonly limits: WaitFeedLimits = SessionWaitFeed.LIMITS,
		private readonly initialCursor?: CommsSessionCursor,
	) {
		if (initialCursor !== undefined) {
			this.identity = SessionWaitFeed.identity(initialCursor);
		}
	}

	/** Add one observation: its state and activity, when they are news. The
	 *  first one names the serving node, so the progress held until now is
	 *  filtered against it. */
	observe(page: SessionObservation): void {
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
		if (page.state === undefined) return;
		const current = this.activityOf(page);
		if (current !== undefined) {
			if (previous?.id !== current.id || before?.state !== page.state) {
				this.push(SessionWaitFeed.activityLine(page.state, current));
			}
			return;
		}
		// A page from another run says nothing about this one: its state is
		// not this run's news, and its outcome speaks for itself.
		if (!this.ownRun(page)) return;
		if (page.state !== before?.state || previous !== undefined) {
			this.push(`${page.state}${page.origin ? ` (${page.origin})` : ""}`);
		}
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
			const kept = Math.max(this.limits.liveLines,
				SessionWaitFeed.CANDIDATE_LINES);
			if (this.candidates.length > kept) {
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
	 *  cursor a caller continues from. */
	result(result: SessionWaitResult, maxChars: number): string {
		const head = `${result.name} ${result.status} after ` +
			`${Math.round(result.waitedMs / 1000)}s.`;
		const tail = SessionWaitFeed.sentence(result);
		const body = this.lines.slice(-this.limits.liveLines);
		const trailer = result.cursor
			? [`cursor: ${JSON.stringify(result.cursor)}`] : [];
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
		return identity === undefined ||
			(cursor.generation === identity.generation &&
				cursor.targetRun === identity.targetRun);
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
