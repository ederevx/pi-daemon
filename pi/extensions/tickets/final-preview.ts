/** pi-daemon — pi's default result preview: the first ten lines, then an
 *  expand hint naming the lines left. */

import {
	keyHint,
	type AgentToolResult,
	type Theme,
} from "@earendil-works/pi-coding-agent";

import { DisplayText } from "./display-text.ts";

export class FinalPreview {
	/** pi's collapsed result preview: FALLBACK_PREVIEW_LINES in its
	 *  interactive tool-execution component. */
	private static readonly PREVIEW_LINES = 10;

	constructor(
		private readonly theme: Theme,
		private readonly expanded: boolean,
	) {}

	text(result: AgentToolResult<unknown>): string {
		const lines = this.plain(result).split("\n");
		const shown = this.expanded
			? lines : lines.slice(0, FinalPreview.PREVIEW_LINES);
		const remaining = lines.length - shown.length;
		let text = shown.map((line) => this.theme.fg("toolOutput", line)).join("\n");
		if (remaining > 0) {
			text += `${this.theme.fg("muted", `\n... (${remaining} more lines,`)} ` +
				`${keyHint("app.tools.expand", "to expand")}${this.theme.fg("muted", ")")}`;
		}
		return text;
	}

	private plain(result: AgentToolResult<unknown>): string {
		return result.content
			.filter((block): block is { type: "text"; text: string } => block.type === "text")
			.map((block) => DisplayText.clean(block.text ?? ""))
			.join("\n");
	}
}
