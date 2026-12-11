import {
	ShellHeredocs,
	type PendingHeredoc,
	type ShellSegment,
} from "./heredocs.ts";
import { ShellQuoting } from "./quoting.ts";

/** Splits shell text into command positions and the bodies that run. */
export class ShellScanner {
	constructor(
		private readonly quoting: ShellQuoting = new ShellQuoting(),
		private readonly heredocs: ShellHeredocs = new ShellHeredocs(),
	) {}

	/** Split into command positions and collect the bodies that run. */
	scan(text: string): { segments: string[]; nested: string[] } {
		const segments: ShellSegment[] = [];
		const nested: string[] = [];
		let pending: PendingHeredoc[] = [];
		let current = "";
		let quote: string | null = null;
		let index = 0;
		const take = (length: number): void => {
			current += text.slice(index, index + length);
			index += length;
		};
		const push = (bound: string): void => {
			const segment = current.trim();
			if (segment !== "") segments.push({ text: segment, bound });
			current = "";
		};
		const consume = (): void => {
			const read = this.heredocs.consume(text, index, pending, segments);
			nested.push(...read.nested);
			index = read.end;
			pending = [];
		};
		while (index < text.length) {
			const char = text[index];
			if (quote === "'") {
				if (char === "'") quote = null;
				take(1);
				continue;
			}
			if (char === "\\") {
				take(2);
				continue;
			}
			if (char === "$" && text[index + 1] === "(") {
				const inner = this.quoting.balanced(text, index + 2);
				nested.push(inner.body);
				// Rebuilt, so an unterminated substitution is closed.
				current += `$(${inner.body})`;
				index = inner.end;
				continue;
			}
			if (quote === '"') {
				if (char === '"') quote = null;
				take(1);
				continue;
			}
			if (char === "'" || char === '"') {
				quote = char;
				take(1);
				continue;
			}
			if (char === "`") {
				const close = this.quoting.closingBacktick(text, index);
				nested.push(text.slice(index + 1, close));
				take(close + 1 - index);
				continue;
			}
			if (text.startsWith("<<<", index)) {
				// A here-string takes one word, not a body, but its expansions run.
				const operand = this.quoting.operand(text.slice(index + 3));
				const source = text.slice(index + 3, index + 3 + operand.end);
				nested.push(...this.quoting.substitutions(source, true));
				take(3 + operand.end);
				continue;
			}
			if (text.startsWith("<<", index)) {
				const declared = this.heredocs.declare(
					text, index + 2, current, segments.length);
				if (declared !== undefined) {
					pending.push(declared.entry);
					current = declared.command;
					index = declared.end;
					continue;
				}
			}
			if (char === "\n") {
				push(char);
				index += 1;
				if (pending.length > 0) consume();
				continue;
			}
			if (char === ";" || char === "(" || char === ")") {
				push(char);
				index += 1;
				continue;
			}
			// `<&3` copies a descriptor; only a bare `&` backgrounds the command.
			if ((char === "&" && !/[<>]/.test(text[index - 1] ?? ""))
				|| char === "|") {
				const doubled = text[index + 1] === char;
				push(doubled ? char + char : char);
				index += doubled ? 2 : 1;
				continue;
			}
			take(1);
		}
		push("");
		if (pending.length > 0) consume();
		return { segments: segments.map((segment) => segment.text), nested };
	}
}
