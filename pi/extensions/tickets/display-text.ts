/** pi-daemon — command output as a terminal may show it: a local copy of
 *  pi's text-output pipeline; neither stripAnsi nor sanitizeBinaryOutput
 *  is exported from the package root. */

export class DisplayText {
	/** The visible lines of a live tail: the newest text after a carriage
	 *  return wins on each line, and a trailing newline adds no blank. */
	static live(tail: string): string[] {
		const lines = tail.split("\n").map((line) => {
			const cr = line.lastIndexOf("\r");
			return cr >= 0 ? line.slice(cr + 1) : line;
		});
		if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
		return lines.map((line) => DisplayText.clean(line));
	}

	static clean(text: string): string {
		return DisplayText.stripAnsi(text)
			.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFF9-\uFFFB]/g, "")
			.replace(/\r/g, "");
	}

	private static stripAnsi(text: string): string {
		if (!text.includes("\u001B") && !text.includes("\u009B")) return text;
		return text.replace(DisplayText.ansiPattern(), "");
	}

	/** ansi-regex's OSC + CSI pattern, as pi's own stripAnsi uses. */
	private static ansiPattern(): RegExp {
		const terminator = "(?:\\u0007|\\u001B\\u005C|\\u009C)";
		const osc = `(?:\\u001B\\][\\s\\S]*?${terminator})`;
		const csi = "[\\u001B\\u009B][[\\]()#;?]*(?:\\d{1,4}(?:[;:]\\d{0,4})*)?[\\dA-PR-TZcf-nq-uy=><~]";
		return new RegExp(`${osc}|${csi}`, "g");
	}
}
