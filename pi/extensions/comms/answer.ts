/**
 * pi-daemon — reading what one agent-comms CLI invocation answered.
 *
 * The CLI prints one JSON object, one per line for `replay --all`, or
 * nothing; a page carries its envelopes under `messages` and its cursor
 * under `cursor`.
 */

export class CommsAnswer {
	/** One JSON object, or one per line for `replay --all`; undefined
	 *  when the CLI printed nothing. */
	static parse(stdout: string): unknown {
		const text = stdout.trim();
		if (!text) return undefined;
		const lines = text.split(/\r?\n/).filter((line) => line.trim());
		if (lines.length === 1) {
			try {
				return JSON.parse(lines[0]);
			} catch {
				return undefined;
			}
		}
		const pages: unknown[] = [];
		for (const line of lines) {
			try {
				pages.push(JSON.parse(line));
			} catch {
				return undefined;
			}
		}
		return pages;
	}

	/** Every envelope an answer carries, in the order it carries them. */
	static envelopes(answer: unknown): Array<Record<string, unknown>> {
		if (Array.isArray(answer)) return answer.flatMap((page) =>
			CommsAnswer.envelopes(page));
		if (!answer || typeof answer !== "object") return [];
		const record = answer as Record<string, unknown>;
		if (Array.isArray(record.messages)) {
			return record.messages.filter((message): message is
				Record<string, unknown> =>
				!!message && typeof message === "object");
		}
		return typeof record.messageId === "string" ? [record] : [];
	}

	/** The cursor sequence of one replay/wait page, when it carries one. */
	static cursor(answer: unknown): number | null {
		const page = Array.isArray(answer) ? answer.at(-1) : answer;
		const cursor = (page as Record<string, unknown> | undefined)
			?.cursor as Record<string, unknown> | undefined;
		const sequence = cursor?.sequence;
		return typeof sequence === "number" ? sequence : null;
	}

	/** The service's send status, when it accepted or queued the message. */
	static sendStatus(answer: unknown): "accepted" | "queued" | undefined {
		const status = (answer as { status?: unknown } | undefined)?.status;
		return status === "accepted" || status === "queued" ? status : undefined;
	}
}
