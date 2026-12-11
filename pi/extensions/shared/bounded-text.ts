/** pi-daemon — the one bound on model-facing tool text. */

export class BoundedText {
	/** The most characters one tool answer shows the model. */
	static readonly TEXT_CHARS = 60000;

	/** `text` whole when it fits, else its first `maxChars` characters
	 *  followed by `suffix`. */
	static truncate(text: string, maxChars: number, suffix: string): string {
		return text.length <= maxChars ? text
			: `${text.slice(0, maxChars)}${suffix}`;
	}

	/** `text` whole when it fits, else cut so that it and `suffix` together
	 *  stay inside `maxChars`. */
	static within(text: string, maxChars: number, suffix: string): string {
		return text.length > maxChars
			? `${text.slice(0, Math.max(maxChars - suffix.length, 0))}${suffix}`
			: text;
	}
}
