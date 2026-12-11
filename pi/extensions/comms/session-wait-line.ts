/**
 * pi-daemon — one session-wait event as the line a reader sees.
 *
 * Prompts, replies, tool calls and results become their display line; a
 * state change names none. The live preview cuts a line at the same
 * character bound the feed always used.
 */

import { BoundedText } from "../shared/bounded-text.ts";
import { CommsMailText } from "./mail-text.ts";
import type { SessionWaitEvent } from "./session-wait-feed.ts";

export class CommsSessionLine {
	private static readonly CHARS = 300;

	/** One event's line, or none for a state change. */
	static of(event: SessionWaitEvent): string | undefined {
		switch (event.type) {
			case "activity":
				return CommsSessionLine.activity(event);
			case "ended":
				return `ended: ${event.reason ?? "gone"}`;
			default:
				return undefined;
		}
	}

	static clip(line: string): string {
		return BoundedText.truncate(line, CommsSessionLine.CHARS, "…");
	}

	private static activity(event: SessionWaitEvent): string {
		if (event.kind === "gap") {
			return "(the conversation changed; reading it from its start)";
		}
		if (event.elided) {
			return `${event.kind ?? "activity"} ${event.entryId ?? ""}` +
				" (elided: too large for a page)";
		}
		const text = CommsMailText.oneLine(event.text ?? "");
		switch (event.kind) {
			case "user":
				return `user: ${text}`;
			case "assistant":
				return `assistant: ${text}`;
			case "renamed":
				return `renamed: ${text}`;
			case "tool_call":
				return `→ ${event.tool ?? "tool"}` +
					(event.args ? ` ${event.args}` : "");
			case "tool_result":
				return `← ${event.tool ?? "tool"}` +
					(event.isError ? " (error)" : "") +
					(text ? `: ${text}` : "");
			case "compaction":
				return "(compacted)";
			default:
				return `${event.kind ?? "activity"} ${event.entryId ?? ""}`
					.trimEnd();
		}
	}
}
