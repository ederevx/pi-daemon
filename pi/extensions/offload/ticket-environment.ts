/** pi-daemon — the shell and environment an offloaded command inherits. */

import { getShellConfig } from "@earendil-works/pi-coding-agent";

export class TicketEnvironment {
	private readonly shell = TicketEnvironment.resolveShell();

	/** The session's shell plus the offloaded command's extra env. An
	 *  offloaded command must run in the same shell the local bash tool
	 *  would, so the owner resolves it once and sends it as PI_SHELL. */
	withShell(extra: Record<string, string>): Record<string, string> {
		return this.shell ? { ...extra, PI_SHELL: this.shell } : extra;
	}

	/** The session env vars the offloaded command should inherit beyond
	 *  the pi process environment pi-rc already forwards. */
	static session(env?: NodeJS.ProcessEnv): Record<string, string> {
		const extra: Record<string, string> = {};
		if (!env) return extra;
		for (const key of [
			"PI_SESSION_ID",
			"PI_SESSION_FILE",
			"PI_PROVIDER",
			"PI_MODEL",
			"PI_REASONING_LEVEL",
		]) {
			const value = env[key];
			if (typeof value === "string" && value) extra[key] = value;
		}
		return extra;
	}

	/** Pi's own shell, or empty when it cannot be resolved. */
	private static resolveShell(): string {
		try {
			return getShellConfig().shell;
		} catch {
			return "";
		}
	}
}
