import { ShellQuoting } from "./quoting.ts";

/** Follows a command's redirections to see what each descriptor reads. */
export class ShellRedirections {
	constructor(private readonly quoting: ShellQuoting = new ShellQuoting()) {}

	/** True when the redirections leave stdin reading the body itself. */
	suppliesStdin(descriptor: string, rest: string): boolean {
		const read = new Map<string, string>([
			[this.descriptorKey(descriptor), "body"],
		]);
		this.apply(rest, read);
		return read.get("0") === "body";
	}

	/** True when a command keeps the stdin a pipe hands it. */
	readsPipeline(
		text: string,
		declared: Array<{ at: number; to: string }>,
	): boolean {
		const read = new Map<string, string>([["0", "pipe"]]);
		this.apply(text, read, declared);
		return read.get("0") === "pipe";
	}

	/** A descriptor spelled one way, so `03` and `3` are the same stream. */
	private descriptorKey(digits: string | undefined): string {
		return String(Number(digits || "0"));
	}

	/**
	 * Follow a command's redirections, recording what each descriptor reads.
	 * A heredoc's own redirection is missing from the text, so `declared` puts
	 * it back where it stood.
	 */
	private apply(
		text: string,
		read: Map<string, string>,
		declared: Array<{ at: number; to: string }> = [],
	): void {
		const where = (digits: string | undefined, fallback: string): string =>
			this.descriptorKey(digits || fallback);
		let quote: string | null = null;
		// Where the operand of the previous redirection ended.
		let consumed = -1;
		for (let index = 0; index <= text.length; index++) {
			for (const heredoc of declared) {
				if (heredoc.at === index) read.set(where(heredoc.to, "0"), "other");
			}
			const char = text[index] ?? "";
			if (char === "\\") {
				index += 1;
				continue;
			}
			if (quote !== null) {
				if (char === quote) quote = null;
				continue;
			}
			if (char === "'" || char === "\"") {
				quote = char;
				continue;
			}
			if (char === "#" && (index === 0 || /\s/.test(text[index - 1] ?? ""))) {
				// A word that starts with `#` begins a comment, which runs to the
				// end of the line and carries no redirection of its own.
				const end = text.indexOf("\n", index);
				index = end < 0 ? text.length : end;
				continue;
			}
			if (char === "$" && text[index + 1] === "(") {
				index = this.quoting.substitutionEnd(text, index + 1);
				continue;
			}
			if (char === "`") {
				index = this.quoting.closingBacktick(text, index);
				continue;
			}
			if (char !== "<" && char !== ">") continue;
			const target = where(this.descriptorNumber(text, index, consumed),
				char === "<" ? "0" : "1");
			const next = text.slice(index + 1);
			if (next.startsWith("(")) {
				index = this.quoting.substitutionEnd(text, index + 1);
				continue;
			}
			if (next.startsWith(char)) {
				consumed = index + 2
					+ this.quoting.operand(next.slice(1)).end;
				index += 1;
				read.set(target, "other");
				continue;
			}
			if (next.startsWith("&")) {
				const operand = this.descriptorOperand(next.slice(1));
				const moved = operand.value;
				consumed = index + 2 + operand.end;
				const digits = moved.replace(/-$/, "");
				if (digits === "") {
					read.set(target, "other");
					continue;
				}
				const source = where(digits, "0");
				read.set(target, read.get(source) ?? "other");
				if (moved !== digits) read.set(source, "other");
				continue;
			}
			consumed = index + 1 + this.quoting.operand(next).end;
			read.set(target, "other");
		}
	}

	/** The descriptor written as its own token before a redirection operator. */
	private descriptorNumber(
		text: string,
		index: number,
		consumed: number,
	): string | undefined {
		let at = index;
		while (at > consumed && /\d/.test(text[at - 1] ?? "")) at -= 1;
		if (at === index) return undefined;
		// A number glued to a word is part of that word, as in `>out3`.
		const before = text[at - 1];
		if (before !== undefined && !/[\s;&|()<>]/.test(before)) return undefined;
		return text.slice(at, index);
	}

	/** The descriptor an `&` copy reads by name, if it is one. */
	private descriptorOperand(text: string): { value: string; end: number } {
		const { word, end } = this.quoting.operand(text);
		return { value: /^\d+-?$/.test(word) ? word : "", end };
	}
}
