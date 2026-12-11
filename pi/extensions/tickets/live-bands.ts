/** pi-daemon — the live view of a partial result: every stream as a
 *  marker band with its share of the tail flush beneath it. */

import { keyHint, type Theme } from "@earendil-works/pi-coding-agent";

import { DisplayText } from "./display-text.ts";
import type { StreamDetail } from "./feed-observations.ts";
import { StreamFold } from "./stream-fold.ts";
import { TicketOutcome } from "./ticket-state.ts";

export class LiveBands {
	/** Lines the live view shares across every stream. */
	private static readonly PARTIAL_LINES = 12;
	private static readonly COMMAND_CHARS = 60;

	constructor(
		private readonly theme: Theme,
		private readonly expanded: boolean,
	) {}

	/** At least one stream; the hint rides the first header so it never
	 *  costs a section its line. */
	text(streams: readonly StreamDetail[]): string {
		const rendered = StreamFold.shown(streams);
		const folded = StreamFold.summary(streams);
		const per = this.linesEach(rendered.length);
		const out: string[] = [];
		let hidden = folded !== null;
		for (const stream of rendered) {
			out.push(this.band(stream));
			const lines = DisplayText.live(stream.tail);
			const shown = per === Infinity ? lines : lines.slice(-per);
			if (shown.length < lines.length || stream.behind) hidden = true;
			for (const line of shown) out.push(this.theme.fg("toolOutput", line));
		}
		if (folded !== null) out.push(this.theme.fg("muted", folded));
		if (hidden && !this.expanded) out[0] += this.hint();
		return out.join("\n");
	}

	private linesEach(count: number): number {
		return this.expanded
			? Infinity
			: Math.max(1, Math.floor(LiveBands.PARTIAL_LINES / count) - 1);
	}

	private band(stream: StreamDetail): string {
		const color = TicketOutcome.color(stream.state, stream.exit);
		return [
			this.theme.fg(color, "▌"),
			this.theme.fg("accent", this.theme.bold(stream.id)),
			this.theme.fg(color, this.stateLabel(stream)),
			this.theme.fg("dim", stream.command.slice(0, LiveBands.COMMAND_CHARS)),
		].join(" ");
	}

	private hint(): string {
		return ` ${this.theme.fg("muted", "(")}` +
			`${keyHint("app.tools.expand", "to expand")}${this.theme.fg("muted", ")")}`;
	}

	private stateLabel(stream: StreamDetail): string {
		switch (stream.state) {
			case "running": {
				// Task age, not wait age: a long-running ticket under a
				// fresh wait must not read as the wait overrunning.
				const base = `running ${Math.round(stream.runtimeSeconds)}s` +
					` (waited ${Math.round(stream.waitSeconds)}s)`;
				return stream.behind ? `${base} ... catching up` : base;
			}
			case "done":
				return stream.exit !== null ? `done exit ${stream.exit}` : "done";
			case "failed":
				return stream.exit !== null ? `failed exit ${stream.exit}` : "failed";
			case "cancelled":
				return "cancelled";
			case "lost":
				return "lost";
		}
	}
}
