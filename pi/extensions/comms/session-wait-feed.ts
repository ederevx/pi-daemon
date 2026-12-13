/**
 * pi-daemon — the bounded snapshot one session wait streams.
 *
 * Owns what a `comms_session_wait` call shows while it holds: the state each
 * observation published and the progress lines its peer sent. Lines are
 * bounded as they arrive, so a long hold costs no more than a short one, and
 * `publish` hands the newest of them to the tool's update callback only when
 * the text changed; the final tool result replaces that text with what the
 * wait concluded.
 */

import { BoundedText } from "../shared/bounded-text.ts";
import type { CommsProgressNotice } from "./progress-protocol.ts";
import type {
	CommsSessionCursor,
	SessionObservation,
	SessionWaitResult,
} from "./protocol.ts";

export class SessionWaitFeed {
	/** Header plus this many lines is pi's collapsed preview, so the live
	 *  tail is never hidden behind an expand hint. */
	private static readonly LIVE_LINES = 9;
	/** One hold keeps this many lines: enough to read back what it saw,
	 *  bounded so a long hold cannot grow. */
	private static readonly KEPT_LINES = 40;
	/** Lines held while the serving node is still unknown. */
	private static readonly CANDIDATE_LINES = 9;

	private readonly lines: string[] = [];
	private readonly candidates: CommsProgressNotice[] = [];
	private latest: SessionObservation | undefined;
	private published = "";
	private closed = false;

	constructor(
		private readonly name: string,
		private readonly deliver: (text: string) => void,
		private readonly peer: string,
		private readonly startedAt = performance.now(),
		private readonly lineChars = 200,
		private readonly initialNodeId?: string,
	) {}

	/** Add one observation: its state, when it is news. The first one
	 *  names the serving node, so the progress held until now is filtered
	 *  against it. */
	observe(page: SessionObservation): void {
		const before = this.latest?.state;
		const first = this.latest === undefined;
		this.latest = page;
		if (first) {
			for (const notice of this.candidates.splice(0)) {
				if (this.accepts(notice)) this.push(notice.text);
			}
		}
		if (page.state === undefined || page.state === before) return;
		this.push(`${page.state}${page.origin ? ` (${page.origin})` : ""}`);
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
			if (this.candidates.length > SessionWaitFeed.CANDIDATE_LINES) {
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
			`${this.name} · ${this.latest?.state ?? "unknown"} · ` +
				`${this.age()}s`,
			...this.lines.slice(-SessionWaitFeed.LIVE_LINES),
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
		const body = this.lines.slice(-SessionWaitFeed.LIVE_LINES);
		const trailer = result.cursor
			? [`cursor: ${JSON.stringify(result.cursor)}`] : [];
		const text = [head, ...body, tail, ...trailer].join("\n");
		return BoundedText.within(text, maxChars, "\n… truncated");
	}

	/** Stop publishing; later lines are dropped. */
	close(): void {
		this.closed = true;
	}

	/** Keep one line, clipped, inside the bounded window. */
	private push(line: string): void {
		this.lines.push(BoundedText.within(
			line.replace(/\s+/g, " ").trim(), this.lineChars, "…"));
		if (this.lines.length > SessionWaitFeed.KEPT_LINES) this.lines.shift();
	}

	private age(): number {
		return Math.round((performance.now() - this.startedAt) / 1000);
	}

	/** What the result line says about the state the run ended in. */
	private static sentence(result: SessionWaitResult): string {
		if (result.status === "timed-out") {
			return result.reason === "not-started"
				? "The run had not started; the peer is still idle."
				: `The run is ${result.state ?? "unknown"}; nothing changed ` +
					"before the bound passed.";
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
