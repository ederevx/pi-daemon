/** The operands and session-shape flags of one ssh argument list. */
export type SshOperands = {
	positional: string[];
	tunnel: boolean;
	info: boolean;
	remoteCommand: boolean;
};

/** Owns the OpenSSH option grammar; stateless. */
export class SshOptions {
	/** Parse ssh options into its operands and the flags that decide the
	 *  session shape. */
	operands(args: string[]): SshOperands {
		let tunnel = false;
		let info = false;
		let remoteCommand = false;
		let index = 0;
		const positional: string[] = [];
		while (index < args.length) {
			const arg = args[index];
			if (!arg.startsWith("-") || arg === "-") {
				positional.push(...args.slice(index));
				break;
			}
			if (arg.startsWith("--")) {
				index += 1;
				continue;
			}
			const letters = arg.slice(1);
			let takesNext = false;
			for (let at = 0; at < letters.length; at++) {
				const letter = letters[at];
				if (letter === "G" || letter === "V") info = true;
				if (letter === "N" || letter === "W") tunnel = true;
				if (!"BbcDEeFIiJLlmOopQRSWw".includes(letter)) {
					continue;
				}
				const attached = letters.slice(at + 1);
				const value = attached !== ""
					? attached : (args[index + 1] ?? "");
				if (letter === "O") info = true;
				if (letter === "o"
					&& /^RemoteCommand=/i.test(value.trim())) {
					remoteCommand = true;
				}
				if (attached === "") takesNext = true;
				break;
			}
			index += takesNext ? 2 : 1;
		}
		return { positional, tunnel, info, remoteCommand };
	}
}
