import { CommandPositionParser } from "./command-position.ts";
import { ShellInvocation } from "./invocation.ts";
import { ShellQuoting } from "./quoting.ts";
import { ShellRedirections } from "./redirections.ts";

/** A heredoc whose body starts after the newline of its own line. */
export type PendingHeredoc = {
	delimiter: string;
	quoted: boolean;
	stripTabs: boolean;
	/** Segments already collected for the declaring command. */
	lineStart: number;
	/** How much of that command's text came before the declaration. */
	offset: number;
	/** The descriptor the body was written to; empty means standard input. */
	descriptor: string;
	/** The rest of the command's own text, where later redirections sit. */
	rest: string;
};

/** One command of the text, and the separator that ended it. */
export type ShellSegment = { text: string; bound: string };

/** Reads heredoc declarations and routes the bodies that run. */
export class ShellHeredocs {
	constructor(
		private readonly quoting: ShellQuoting = new ShellQuoting(),
		private readonly commands: CommandPositionParser =
			new CommandPositionParser(),
		private readonly shells: ShellInvocation = new ShellInvocation(),
		private readonly redirections: ShellRedirections =
			new ShellRedirections(),
	) {}

	/** Read the declaration whose operand starts at `start`; `current` is
	 *  the declaring command so far, returned without its descriptor. */
	declare(
		text: string,
		start: number,
		current: string,
		lineStart: number,
	): { entry: PendingHeredoc; command: string; end: number } | undefined {
		const word = this.word(text, start);
		if (word === undefined) return undefined;
		const descriptor = /(?:^|\s)(\d*)$/.exec(current)?.[1] ?? "";
		const command = current.slice(0, current.length - descriptor.length);
		return {
			command,
			end: word.end,
			entry: {
				delimiter: word.delimiter,
				quoted: word.quoted,
				stripTabs: word.stripTabs,
				lineStart,
				offset: command.trim().length,
				descriptor,
				rest: this.commandRest(text, word.end),
			},
		};
	}

	/** Take the queued bodies, returning the text in them that runs. */
	consume(
		text: string,
		start: number,
		pending: PendingHeredoc[],
		segments: ShellSegment[],
	): { nested: string[]; end: number } {
		const nested: string[] = [];
		let end = start;
		for (const entry of pending) {
			const body = this.body(text, end, entry);
			end = body.end;
			if (this.redirections.suppliesStdin(entry.descriptor, entry.rest)
				&& this.readers(entry, pending, segments)
					.some((segment) => this.runsStdin(segment))) {
				nested.push(body.text);
			}
			// An unquoted body expands even when a shell reads it as a program,
			// and an escaped substitution is left for that shell to resolve.
			if (!entry.quoted) {
				nested.push(...this.quoting.substitutions(body.raw, false));
			}
		}
		return { nested, end };
	}

	/** The declaring command, and the commands a pipe feeds from it. */
	private readers(
		entry: PendingHeredoc,
		pending: PendingHeredoc[],
		segments: ShellSegment[],
	): string[] {
		const readers = [segments[entry.lineStart]?.text ?? ""];
		for (let later = entry.lineStart + 1; later < segments.length
			&& segments[later - 1].bound === "|"; later++) {
			// A command that redirects its own stdin does not read the pipe.
			const declared = pending
				.filter((other) => other.lineStart === later)
				.map((other) => ({ at: other.offset, to: other.descriptor }));
			const text = segments[later].text;
			if (!this.redirections.readsPipeline(text, declared)) break;
			readers.push(text);
		}
		return readers;
	}

	private runsStdin(segment: string): boolean {
		const command = this.commands.resolve(segment);
		return command !== undefined && this.shells.readsStdin(command);
	}

	/** The `<<` operand: an optional `-`, the delimiter, and its end. */
	private word(
		text: string,
		start: number,
	): {
		delimiter: string;
		quoted: boolean;
		stripTabs: boolean;
		end: number;
	} | undefined {
		let index = start;
		const stripTabs = text[index] === "-";
		if (stripTabs) index += 1;

		while (text[index] === " " || text[index] === "\t") index += 1;
		let delimiter = "";
		let quoted = false;
		let quote: string | null = null;
		while (index < text.length) {
			const char = text[index];
			if (quote === null) {
				if (char === "$" && text[index + 1] === "'") {
					quoted = true;
					const inner = this.quoting.ansiQuoted(text.slice(index + 2));
					delimiter += inner.word;
					index += 2 + inner.consumed;
					continue;
				}
				if (char === "'" || char === '"') {
					quoted = true;
					quote = char;
					index += 1;
					continue;
				}
				if (char === "\\") {
					// A backslash-newline continues the line and quotes nothing.
					const escaped = text[index + 1] ?? "";
					if (escaped !== "\n") {
						quoted = true;
						delimiter += escaped;
					}
					index += 2;
					continue;
				}
				if (/[\s;|&<>()]/.test(char)) break;
				delimiter += char;
				index += 1;
				continue;
			}
			if (char === quote) {
				quote = null;
				index += 1;
				continue;
			}
			if (quote === '"' && char === "\\") {
				delimiter += this.quoting.doubleQuoteEscape(text[index + 1] ?? "");
				index += 2;
				continue;
			}
			delimiter += char;
			index += 1;
		}
		return delimiter === "" && !quoted ? undefined
			: { delimiter, quoted, stripTabs, end: index };
	}

	/** The body up to its delimiter line, as the command receives it. */
	private body(
		text: string,
		start: number,
		entry: PendingHeredoc,
	): { raw: string; text: string; end: number } {
		const lines: string[] = [];
		let index = start;
		while (index < text.length) {
			let line = this.line(text, index, entry);
			index = line.end;
			// A trailing backslash joins the next line to this one, and the
			// line the join forms may carry the delimiter at its end.
			while (!entry.quoted && this.continues(line.text)) {
				line.text = line.text.slice(0, -1);
				const next = this.line(text, index, entry);
				line = { text: line.text + next.text, end: next.end };
				index = line.end;
			}
			if (line.text === entry.delimiter) {
				return this.result(lines, entry, index);
			}
			lines.push(line.text);
		}
		return this.result(lines, entry, text.length);
	}

	/** One raw line of a body, its tabs stripped when `<<-` asked for it. */
	private line(
		text: string,
		start: number,
		entry: PendingHeredoc,
	): { text: string; end: number } {
		const stop = text.indexOf("\n", start);
		const end = stop < 0 ? text.length : stop;
		const raw = text.slice(start, end);
		return {
			text: entry.stripTabs ? raw.replace(/^\t+/, "") : raw,
			end: Math.min(end + 1, text.length),
		};
	}

	/** True when the line ends in an unescaped backslash. */
	private continues(line: string): boolean {
		const trailing = /\\+$/.exec(line)?.[0].length ?? 0;
		return trailing % 2 === 1;
	}

	/** The body as written, and as delivered: an unquoted one loses its escapes. */
	private result(
		lines: string[],
		entry: PendingHeredoc,
		end: number,
	): { raw: string; text: string; end: number } {
		const raw = lines.join("\n");
		return {
			raw,
			text: entry.quoted ? raw : raw.replace(/\\([$`\\])/g, "$1"),
			end,
		};
	}

	/** The rest of the declaring command, up to the next `;` or pipe. */
	private commandRest(text: string, start: number): string {
		let quote: string | null = null;
		for (let index = start; index < text.length; index++) {
			const char = text[index];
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
			if ((char === "$" || char === "<" || char === ">")
				&& text[index + 1] === "(") {
				// A separator inside a substitution belongs to that command.
				index = this.quoting.substitutionEnd(text, index + 1);
				continue;
			}
			if (char === "`") {
				index = this.quoting.closingBacktick(text, index);
				continue;
			}
			if (char === "#" && (index === start || /\s/.test(text[index - 1] ?? ""))) {
				return text.slice(start, index);
			}
			if (char === ";" || char === "|" || char === "\n") {
				return text.slice(start, index);
			}
			if (char === "&" && text[index - 1] !== "<" && text[index - 1] !== ">") {
				return text.slice(start, index);
			}
		}
		return text.slice(start);
	}
}
