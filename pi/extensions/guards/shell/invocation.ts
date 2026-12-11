import type { ShellCommand } from "./command-position.ts";
import { ShellQuoting } from "./quoting.ts";

/** Decides how a shell command takes its program. */
export class ShellInvocation {
	static readonly SHELL_NAMES: ReadonlySet<string> = new Set([
		"bash", "sh", "zsh", "dash", "ksh",
	]);

	constructor(private readonly quoting: ShellQuoting = new ShellQuoting()) {}

	/** The argument of a `-c` flag, when the command is a shell with one. */
	script(command: ShellCommand): string | undefined {
		if (!ShellInvocation.SHELL_NAMES.has(command.name)) return undefined;
		const args = command.args;
		for (let index = 0; index < args.length; index++) {
			const arg = args[index];
			if (arg === "--") return undefined;
			if (!arg.startsWith("-")) return undefined;
			if (arg === "-c" || /^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) {
				return args[index + 1] ?? "";
			}
		}
		return undefined;
	}

	/** A shell with no script operand runs the program on its stdin. */
	readsStdin(command: ShellCommand): boolean {
		if (!ShellInvocation.SHELL_NAMES.has(command.name)) return false;
		// Options are read in order; the first operand names a script unless
		// `-s` already asked for the program on stdin.
		let stdin = false;
		let rest = false;
		const args = command.args;
		for (let at = 0; at < args.length; at++) {
			const arg = args[at];
			// Quotes are marked in `arg`; the value a shell passes carries none.
			const value = arg.replace(/\u0001/g, "");
			if (rest) {
				// After `--` every word is an operand, but one that may vanish
				// cannot stand for a script.
				if (!this.quoting.mayVanish(arg)) return stdin;
				continue;
			}
			if (value === "--") {
				rest = true;
				continue;
			}
			if (value === "-") continue;
			if (value.startsWith("--")) {
				if (/^--(rcfile|init-file)$/.test(value)) at += 1;
				continue;
			}
			if (!/^[-+][A-Za-z]/.test(value)) {
				// A substitution may expand to nothing, leaving no operand at all.
				if (this.quoting.mayVanish(arg)) continue;
				return stdin;
			}
			// Short-option bundles are read a letter at a time, and a leading `+`
			// turns an option off instead of on.
			const enabled = value[0] === "-";
			const flags = value.slice(1).split("");
			for (let flag = 0; flag < flags.length; flag++) {
				if (flags[flag] === "c") return false;
				if (flags[flag] === "s") stdin = enabled;
				if (flags[flag] !== "o" && flags[flag] !== "O") continue;
				// `-o` names an option, and the rest of the bundle or the next
				// word is its value.
				if (flag + 1 === flags.length) at += 1;
				break;
			}
		}
		return true;
	}
}
