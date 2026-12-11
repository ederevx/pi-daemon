/** The command a segment runs, launchers and assignments removed. */
import { ShellWords } from "./words.ts";

export type ShellCommand = { name: string; args: string[] };

/** The options of a launcher that take the next word as their value. */
type LauncherOptions = { short: string; long: readonly string[] };

/** Owns command position: what precedes the command word; stateless. */
export class CommandPositionParser {
	/** Shell control words that are not the command itself. */
	static readonly KEYWORDS: ReadonlySet<string> = new Set([
		"if", "then", "else", "elif", "fi", "while", "until", "do",
		"done", "for", "in", "esac", "case", "function", "{", "}",
		"!", "time",
	]);
	static readonly LAUNCHERS: ReadonlyMap<string, LauncherOptions> = new Map([
		["sudo", { short: "ugpCTrUt", long: ["user", "group", "prompt",
			"close-from", "chdir", "role", "type", "other-user", "host"] }],
		["env", { short: "uCS", long: ["unset", "chdir", "split-string"] }],
		["nohup", { short: "", long: [] }],
		["exec", { short: "", long: [] }],
		["command", { short: "", long: [] }],
		["builtin", { short: "", long: [] }],
		["time", { short: "", long: [] }],
		["timeout", { short: "sk", long: ["signal", "kill-after"] }],
		["nice", { short: "n", long: ["adjustment"] }],
		["ionice", { short: "cnpu",
			long: ["class", "classdata", "pid", "pgid"] }],
		["stdbuf", { short: "ioe", long: ["input", "output", "error"] }],
		["xargs", { short: "nIPEsLdas", long: ["delimiter", "max-args",
			"max-procs", "max-chars", "arg-file", "replace", "eof"] }],
		["sshpass", { short: "pfd", long: ["password"] }],
		["setsid", { short: "", long: [] }],
	]);

	constructor(private readonly words: ShellWords = new ShellWords()) {}

	/** The command a segment runs, or undefined when it runs none. */
	resolve(segment: string): ShellCommand | undefined {
		const words = this.words.split(segment);
		let index = 0;
		while (index < words.length) {
			const word = words[index];
			const name = this.basename(word);
			const options = CommandPositionParser.LAUNCHERS.get(name);
			if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)
				|| CommandPositionParser.KEYWORDS.has(word)
				|| word.startsWith("-")) {
				index += 1;
			} else if (options !== undefined) {
				index = this.skipLauncher(name, options, words, index + 1);
			} else {
				return { name, args: words.slice(index + 1) };
			}
		}
		return undefined;
	}

	/** A program's own name, its path and quote marks removed. */
	basename(word: string): string {
		const parts = word.split(/[\\/]/);
		return (parts[parts.length - 1] ?? "").replace(/\u0001/g, "");
	}

	/** The index of the word a launcher runs. */
	private skipLauncher(
		name: string,
		options: LauncherOptions,
		words: string[],
		start: number,
	): number {
		let index = start;
		while (index < words.length) {
			const arg = words[index];
			if (arg === "--") return index + 1;
			if (!arg.startsWith("-") || arg === "-") break;
			index += this.takesValue(options, arg) ? 2 : 1;
		}
		// timeout's first operand is a duration, never the command.
		return name === "timeout" ? index + 1 : index;
	}

	private takesValue(options: LauncherOptions, arg: string): boolean {
		// An inline `--name=value` is no listed name, so it takes no word.
		if (arg.startsWith("--")) return options.long.includes(arg.slice(2));
		return arg.length === 2 && options.short.includes(arg[1]);
	}
}
