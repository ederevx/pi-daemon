/** pi-daemon — the dock's drawn lines and what each answers to:
 *  settings-styled borders, the session and global sections, the
 *  selected row, its expanded command and output tail, and the
 *  click-to-toggle hit map. */

import {
	DynamicBorder,
	getSettingsListTheme,
	truncateTail,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";

import type { Ticket } from "./ticket-record.ts";
import type { DockExpansion } from "./dock-expansion.ts";
import type { DockRows } from "./dock-rows.ts";

export interface DockTheme {
	fg: (role: string, text: string) => string;
}

export class DockView {
	/** Rows drawn before the list scrolls to the selection. */
	private static readonly MAX_ROWS = 12;
	private static readonly HINT =
		"  up/down navigate - enter expand - tab sections - c cancel/remove - esc close (live)";

	private readonly styles = getSettingsListTheme();
	private readonly border = new DynamicBorder(
		(text: string) => this.theme?.fg("border", text) ?? text);
	private theme: DockTheme | null = null;
	private rowAt = new Map<number, number>();
	private othersAt: number | null = null;

	constructor(
		private readonly rows: DockRows,
		private readonly expansion: DockExpansion,
	) {}

	themed(theme: DockTheme): void {
		this.theme = theme;
	}

	hit(y: number): "others" | number | null {
		return y === this.othersAt ? "others" : this.rowAt.get(y) ?? null;
	}

	render(width: number): string[] {
		const lines = [...this.border.render(width)];
		if (this.rows.visible.length === 0 && this.rows.othersCount === 0) {
			const msg = this.rows.error
				? `  Daemon unreachable: ${this.rows.error}`
				: "  No daemon tickets.";
			lines.push(this.styles.hint(truncateToWidth(msg, width)));
		} else {
			lines.push(...this.body(width));
		}
		lines.push(this.styles.hint(truncateToWidth(DockView.HINT, width)));
		lines.push(...this.border.render(width));
		return lines;
	}

	private body(width: number): string[] {
		const { visible, selected, sessionCount, othersCount } = this.rows;
		const count = Math.min(visible.length, DockView.MAX_ROWS);
		const start = Math.max(0, Math.min(
			selected - Math.floor(count / 2), visible.length - count));
		const end = Math.min(start + count, visible.length);
		const lines: string[] = [];
		this.rowAt = new Map();
		this.othersAt = null;
		// Section headers: this session's tickets always on top; the
		// global list starts collapsed (tab or clicking the header
		// toggles it).
		let othersDrawn = sessionCount === 0;
		if (sessionCount > 0) {
			lines.push(this.heading(`\u25cf Session (${sessionCount})`, width));
		} else if (othersCount > 0) {
			this.othersHeading(lines, width);
		}
		for (let i = start; i < end; i++) {
			if (!othersDrawn && i >= sessionCount && othersCount > 0) {
				this.othersHeading(lines, width);
				othersDrawn = true;
			}
			lines.push(this.row(visible[i], i === selected, width));
			// The map counts the border line above the body, so it is read
			// after the push.
			this.rowAt.set(lines.length, i);
			if (this.expansion.isOpen(visible[i].id)) {
				lines.push(...this.detail(visible[i], width));
			}
		}
		if (start > 0 || end < visible.length) {
			lines.push(this.styles.hint(truncateToWidth(
				`  (${selected + 1}/${visible.length})`, width)));
		}
		return lines;
	}

	private othersHeading(lines: string[], width: number): void {
		const caret = this.rows.othersOpen ? "\u25bc" : "\u25b6";
		lines.push(this.heading(
			`${caret} Other sessions (${this.rows.othersCount})`, width));
		this.othersAt = lines.length;
	}

	private heading(text: string, width: number): string {
		return truncateToWidth(
			"  " + this.styles.label(text, false), width);
	}

	private row(ticket: Ticket, selected: boolean, width: number): string {
		const when = new Date((ticket.started ?? ticket.created) * 1000)
			.toLocaleTimeString("en-GB");
		const label = `${ticket.id}  ${when}`;
		const value = `${ticket.status}${
			ticket.exit !== null ? ` exit ${ticket.exit}` : ""} - ${
			ticket.command.length > 40 ? ticket.command.slice(0, 37) + "..." : ticket.command}`;
		const prefix = selected ? this.styles.cursor : "  ";
		return truncateToWidth(
			prefix
				+ this.styles.label(truncateToWidth(label, 16) + "  ", selected)
				+ this.styles.value(value, selected),
			width);
	}

	private detail(ticket: Ticket, width: number): string[] {
		const lines: string[] = [];
		// Expanded detail: full command and output tail, wrapped.
		for (const part of DockView.wrap(ticket.command, width - 4)) {
			lines.push(this.styles.hint(`    ${part}`));
		}
		const output = this.expansion.output(ticket.id);
		if (output !== undefined) {
			const trunc = truncateTail(output, {
				maxLines: 14, maxBytes: 8 << 10,
			});
			for (const line of trunc.content.split("\n")) {
				for (const part of DockView.wrap(line, width - 4)) {
					lines.push(this.styles.hint(`    ${part}`));
				}
			}
		} else {
			lines.push(this.styles.hint("    loading output..."));
		}
		return lines;
	}

	/** Character-wrap text to width (0/negative width returns it as-is). */
	private static wrap(text: string, width: number): string[] {
		if (width <= 0 || text.length <= width) return [text];
		const out: string[] = [];
		for (let i = 0; i < text.length; i += width) {
			out.push(text.slice(i, i + width));
		}
		return out;
	}
}
