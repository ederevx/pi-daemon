/** pi-daemon — refuses a bash call whose point is to wait. A handed-off
 *  command is already daemon-owned and its result is steered in
 *  automatically, so a blocking wait belongs to `daemon_tasks result ...
 *  wait`, never to a `sleep`. Only command positions count, so a `sleep`
 *  word in an argument (`grep sleep file`) is not a wait and stays
 *  allowed. */

export class SleepGuard {
	/** Words that still leave `sleep` the first real command word. */
	private static readonly LAUNCHERS = new Set([
		"sudo", "nohup", "time", "env", "command", "exec", "timeout",
	]);

	/** True when any command in the compound line is a sleep call. */
	blocks(command: string): boolean {
		return command
			.split(/\n|[;&|()]+/)
			.some((segment) => this.sleeps(segment.trim().split(/\s+/)));
	}

	/** True when the segment's first real word is `sleep`, skipping
	 *  leading assignments, options, durations, shell keywords, and
	 *  launchers. */
	private sleeps(words: string[]): boolean {
		for (const word of words) {
			if (!word) continue;
			if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) continue;
			if (/^-/.test(word)) continue;
			if (/^[0-9.]+[smhd]?$/.test(word)) continue;
			if (word === "do" || word === "then" || word === "else") continue;
			if (SleepGuard.LAUNCHERS.has(word)) continue;
			return word === "sleep";
		}
		return false;
	}
}
