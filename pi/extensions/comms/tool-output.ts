/**
 * pi-daemon — one rendering for every agent-comms tool result.
 *
 * The mail tools name the cut length in their truncation notice and keep
 * the CLI's stderr in the details; the session tools print neither. Both
 * share the answer text, the refusal, the failure lines and the details
 * shape, which this owner keeps per family.
 */

import type { CommsOutcome } from "./client.ts";
import { CommsExit } from "./exit.ts";
import { BoundedText } from "../shared/bounded-text.ts";

/** One tool's answer, already rendered for pi. */
export interface CommsToolResult {
	content: Array<{ type: "text"; text: string }>;
	structuredContent?: unknown;
	details: Record<string, unknown>;
	isError?: boolean;
}

/** The streamed tool-window update. */
export type CommsToolUpdate = (update: {
	content: Array<{ type: "text"; text: string }>;
	details: Record<string, unknown>;
}) => void;

export class CommsToolOutput {
	private constructor(
		private readonly notice: (chars: number) => string,
		private readonly keepsStderr: boolean,
	) {}

	static mail(): CommsToolOutput {
		return new CommsToolOutput(
			(chars) => `\n… truncated (${chars} chars)`,
			true,
		);
	}

	static session(): CommsToolOutput {
		return new CommsToolOutput(() => "\n… truncated", false);
	}

	/** A request the tool itself refuses, before any CLI runs. */
	static refusal(text: string): CommsToolResult {
		return {
			content: [{ type: "text", text }],
			isError: true,
			details: {},
		};
	}

	/** Render one outcome: the answer on success, the CLI's stderr and exit
	 *  code on failure, with the answer kept in details either way. */
	result(
		outcome: CommsOutcome,
		extra: Record<string, unknown> = {},
		accepted = false,
	): CommsToolResult {
		const ok = accepted || (outcome.exitCode === CommsExit.OK
			&& outcome.answer !== undefined);
		if (!ok) return this.failure(outcome, extra);
		return {
			content: [{ type: "text", text: this.answer(outcome.answer) }],
			structuredContent: outcome.answer,
			details: this.details(outcome, extra),
		};
	}

	failure(
		outcome: CommsOutcome,
		extra: Record<string, unknown> = {},
		trailer?: string,
	): CommsToolResult {
		const head = outcome.missingBinary
			? `pi-comms not found at ${outcome.missingBinary}`
			: `pi-comms ${outcome.command} failed: exit ${outcome.exitCode} ` +
				`(${outcome.killed ? "cancelled" : CommsExit.label(outcome.exitCode)})`;
		const lines = [head];
		if (outcome.stderr.trim()) lines.push(outcome.stderr.trim());
		if (outcome.answer !== undefined) {
			lines.push(this.answer(outcome.answer));
		}
		if (trailer !== undefined) lines.push(trailer);
		return {
			content: [{ type: "text", text: lines.join("\n") }],
			isError: true,
			details: this.details(outcome, extra),
		};
	}

	private details(
		outcome: CommsOutcome,
		extra: Record<string, unknown>,
	): Record<string, unknown> {
		return {
			command: outcome.command,
			argv: outcome.argv,
			exitCode: outcome.exitCode,
			...(this.keepsStderr ? { stderr: outcome.stderr } : {}),
			answer: outcome.answer,
			...extra,
		};
	}

	private answer(value: unknown): string {
		if (value === undefined) return "ok";
		let text: string;
		try {
			text = JSON.stringify(value);
		} catch {
			text = String(value);
		}
		return BoundedText.truncate(
			text, BoundedText.TEXT_CHARS, this.notice(text.length));
	}
}
