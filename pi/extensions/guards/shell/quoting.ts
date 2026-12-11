/** Shared shell quoting and substitution rules. */
export class ShellQuoting {
	/** The index of the parenthesis closing the one at `start`, or the end.
	 *  `bareEscapes` says whether a backslash outside quotes escapes. */
	private closingParen(
		text: string,
		start: number,
		bareEscapes: boolean,
	): number {
		let depth = 0;
		let quote: string | null = null;
		for (let index = start; index < text.length; index++) {
			const char = text[index];
			if (char === "\\" && (bareEscapes || quote !== null)) {
				index += 1;
				continue;
			}
			if (quote !== null) {
				if (char === quote) quote = null;
				continue;
			}
			if (char === "'" || char === '"') quote = char;
			else if (char === "(") depth += 1;
			else if (char === ")" && --depth === 0) return index;
		}
		return text.length;
	}

	/** The end of the substitution whose parenthesis opens at `start`. */
	substitutionEnd(text: string, start: number): number {
		return this.closingParen(text, start, true);
	}

	/** The `$(...)` body starting at `start`, just past its parenthesis. */
	balanced(text: string, start: number): { body: string; end: number } {
		const close = this.closingParen(text, start - 1, false);
		return {
			body: text.slice(start, close),
			end: Math.min(close + 1, text.length),
		};
	}

	/** The index of the backtick closing the one at `open`, or the end. */
	closingBacktick(text: string, open: number): number {
		const close = text.indexOf("`", open + 1);
		return close < 0 ? text.length : close;
	}

	/** The substitutions text runs; `quoting` lets quotes leave one literal,
	 *  which a word's do and a heredoc body's do not. */
	substitutions(text: string, quoting: boolean): string[] {
		const bodies: string[] = [];
		let quote: string | null = null;
		let index = 0;
		while (index < text.length) {
			const char = text[index];
			if (char === "\\" && quote !== "'") {
				index += 2;
			} else if (quoting && quote === null
				&& (char === "'" || char === '"')) {
				quote = char;
				index += 1;
			} else if (char === quote) {
				quote = null;
				index += 1;
			} else if (quote !== "'" && char === "$"
				&& text[index + 1] === "(") {
				const inner = this.balanced(text, index + 2);
				bodies.push(inner.body);
				index = inner.end;
			} else if (quote !== "'" && char === "`") {
				const close = this.closingBacktick(text, index);
				bodies.push(text.slice(index + 1, close));
				index = close + 1;
			} else {
				index += 1;
			}
		}
		return bodies;
	}

	/** What a backslash and `escaped` leave inside double quotes. */
	doubleQuoteEscape(escaped: string): string {
		// A backslash-newline vanishes; otherwise only these are special.
		if (escaped === "\n") return "";
		return /[$`"\\]/.test(escaped) ? escaped : "\\" + escaped;
	}

	/** The word a redirection takes, and where it ends in the source. */
	operand(text: string): { word: string; end: number } {
		let word = "";
		let end = text.length;
		for (let index = 0; index < text.length; index++) {
			const char = text[index] ?? "";
			if (char === "\\") {
				index += 1;
				// A backslash-newline continues the word and leaves nothing behind.
				if (text[index] !== "\n") word += text[index] ?? "";
				continue;
			}
			if (char === "$" && text[index + 1] === "'") {
				const quoted = this.ansiQuoted(text.slice(index + 2));
				word += quoted.word;
				index += 1 + quoted.consumed;
				continue;
			}
			if (char === "'" || char === "\"") {
				const close = text.indexOf(char, index + 1);
				word += this.quotedWord(
					text.slice(index + 1, close < 0 ? text.length : close), char);
				index = close < 0 ? text.length : close;
				continue;
			}
			if (word === "" && /\s/.test(char)) continue;
			if (/[\s;|&<>()]/.test(char)) {
				end = index;
				break;
			}
			word += char;
		}
		return { word, end };
	}

	/** An ANSI-C quoted word's value and the source it spans. */
	ansiQuoted(text: string): { word: string; consumed: number } {
		let word = "";
		for (let index = 0; index < text.length; index++) {
			const char = text[index];
			if (char === "'") return { word: this.beforeNul(word), consumed: index + 1 };
			if (char !== "\\") {
				word += char;
				continue;
			}
			index += 1;
			const slice = text.slice(index, index + 9);
			const code = /^u([0-9a-fA-F]{1,4})/.exec(slice)?.[1]
				?? /^U([0-9a-fA-F]{1,8})/.exec(slice)?.[1];
			const point = code === undefined ? -1 : parseInt(code, 16);
			if (point >= 0 && point <= 0x10ffff) {
				index += code.length;
				word += String.fromCodePoint(point);
				continue;
			}
			const octal = /^[0-7]{1,3}/.exec(text.slice(index, index + 3))?.[0];
			if (octal !== undefined) {
				index += octal.length - 1;
				word += String.fromCharCode(parseInt(octal, 8));
				continue;
			}
			const hex = /^x([0-9a-fA-F]{1,2})/.exec(text.slice(index, index + 3))?.[1];
			if (hex !== undefined) {
				index += hex.length;
				word += String.fromCharCode(parseInt(hex, 16));
				continue;
			}
			const escaped = text[index] ?? "";
			word += /['"\\?]/.test(escaped) ? escaped : "\\" + escaped;
		}
		return { word: this.beforeNul(word), consumed: text.length };
	}

	/** Bash cannot hold a NUL, so a value ends at the first one. */
	private beforeNul(word: string): string {
		const nul = word.indexOf("\u0000");
		return nul < 0 ? word : word.slice(0, nul);
	}

	/** A quoted word's value: single quotes are literal, double quotes decode. */
	private quotedWord(content: string, quote: string): string {
		if (quote === "'") return content;
		let word = "";
		for (let index = 0; index < content.length; index++) {
			const char = content[index];
			if (char !== "\\") {
				word += char;
				continue;
			}
			const escaped = content[index + 1] ?? "";
			index += 1;
			word += this.doubleQuoteEscape(escaped);
		}
		return word;
	}

	/** True when the whole word can expand to nothing at all. */
	mayVanish(word: string): boolean {
		let index = 0;
		while (index < word.length) {
			if (!word.startsWith("$(", index) && word[index] !== "`") return false;
			const end = word[index] === "`"
				? word.indexOf("`", index + 1)
				: this.substitutionEnd(word, index + 1);
			if (end < 0) return false;
			index = end + 1;
		}
		return word.length > 0;
	}
}
