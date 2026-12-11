/**
 * pi-daemon — the TUI view of a live `daemon_tasks` result.
 *
 * A partial result draws every stream as a marker band - an
 * outcome-colored `▌` glyph, the ticket id in the accent color, its
 * state and command - with that ticket's output flush beneath it, a
 * fair share of the tail each, so several tickets stay visible at once
 * and output cannot be mistaken for a marker. Raw command output has no
 * kinds to color, so the band is what sets output apart. A
 * final result reproduces pi's default tool renderer exactly (the first
 * ten lines, then an expand hint) because a throwing renderer falls back
 * to that and the fallback must not depend on us. Used only by the
 * interactive renderer: print and rpc modes never call it, so the
 * model-facing result text is untouched.
 */

import {
	type AgentToolResult,
	type Theme,
	type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";

import type { StreamDetail } from "./feed-observations.ts";
import { FinalPreview } from "./final-preview.ts";
import { LiveBands } from "./live-bands.ts";
import {
	TicketOutcome,
	type OutcomeRole,
	type TicketState,
} from "./ticket-state.ts";

/** The part of pi's render context this view reads. */
export interface StreamViewSlot {
	lastComponent?: unknown;
}

/** The outcome color shared with the delivery card. */
export function outcomeColor(state: TicketState, exit: number | null): OutcomeRole {
	return TicketOutcome.color(state, exit);
}

export class TicketStreamView {
	/** Render one result into a reusable Text component. */
	render(
		result: AgentToolResult<unknown>,
		options: ToolRenderResultOptions,
		theme: Theme,
		slot: StreamViewSlot,
	): Component {
		const component = slot.lastComponent instanceof Text
			? slot.lastComponent
			: new Text("", 0, 0);
		component.setText(this.body(result, options, theme));
		return component;
	}

	private body(
		result: AgentToolResult<unknown>,
		options: ToolRenderResultOptions,
		theme: Theme,
	): string {
		const streams = (result.details as { streams?: StreamDetail[] } | undefined)
			?.streams;
		if (options.isPartial && streams && streams.length > 0) {
			return new LiveBands(theme, options.expanded).text(streams);
		}
		return new FinalPreview(theme, options.expanded).text(result);
	}
}
