import { ShellQuoting } from "./quoting.ts";

/** Splits one shell segment into words, quotes removed. */
export class ShellWords {
	constructor(private readonly quoting: ShellQuoting = new ShellQuoting()) {}

	/** Words of one segment, quotes removed and redirections dropped. */
	split(segment: string): string[] {
		const words: string[] = [];
		let current = "";
		let quote: string | null = null;
		let index = 0;
		const flush = (): void => {
			if (current !== "") words.push(current);
			current = "";
		};
		while (index < segment.length) {
			const char = segment[index];
			if (quote === "'") {
				if (char === "'") quote = null;
				else current += char;
				index += 1;
				continue;
			}
			if (quote === '"') {
				if (char === "\\") {
					current += segment[index + 1] ?? "";
					index += 2;
					continue;
				}
				if (char === '"') quote = null;
				else current += char;
				index += 1;
				continue;
			}
			if (char === "'" || char === '"') {
				quote = char;
				current += "\u0001";
				index += 1;
				continue;
			}
			if (char === "#" && current === "") {
				// A word that starts with `#` begins a comment, which runs to the
				// end of the line and carries no syntax of its own.
				const end = segment.indexOf("\n", index);
				index = end < 0 ? segment.length : end;
				continue;
			}
			if (char === "\\") {
				// A backslash-newline continues the word and leaves nothing behind.
				if (segment[index + 1] !== "\n") current += segment[index + 1] ?? "";
				index += 2;
				continue;
			}
			if ((char === "$" || char === "<" || char === ">")
				&& segment[index + 1] === "(") {
				const end = this.quoting.substitutionEnd(segment, index + 1) + 1;
				current += segment.slice(index, end);
				index = end;
				continue;
			}
			if (segment.startsWith("<<<", index)) {
				// A here-string takes one word, and neither is a command word.
				if (!/^\d*$/.test(current)) flush();
				current = "";
				index += 3 + this.quoting.operand(segment.slice(index + 3)).end;
				continue;
			}
			if (char === "`") {
				const end = segment.indexOf("`", index + 1) + 1;
				current += segment.slice(index, end === 0 ? segment.length : end);
				index = end === 0 ? segment.length : end;
				continue;
			}
			if (/\s/.test(char)) {
				flush();
				index += 1;
				continue;
			}
			current += char;
			index += 1;
		}
		flush();
		return this.withoutRedirections(words);
	}

	private withoutRedirections(words: string[]): string[] {
		const kept: string[] = [];
		for (let index = 0; index < words.length; index++) {
			const word = words[index];
			if (/^\d*(>>?|<<?)(&\d+)?$/.test(word)) {
				if (/^\d*(>>?|<<?)$/.test(word)) index += 1;
				continue;
			}
			if (/^\d*(>>?|<<?)&$/.test(word)) {
				// `3<& 3` names its source in the next word.
				index += 1;
				continue;
			}
			if (/^\d*(>>?|<<?).+/.test(word)) continue;
			kept.push(word);
		}
		return kept;
	}
}
