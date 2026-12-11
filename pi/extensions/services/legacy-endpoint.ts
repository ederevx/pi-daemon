import { homedir } from "node:os";
import { join } from "node:path";

/** Owns the pre-discovery runtime path. */
export class LegacyEndpoint {
	private readonly env: NodeJS.ProcessEnv;
	private readonly platform: string;

	constructor(
		env: NodeJS.ProcessEnv = process.env,
		platform: string = process.platform,
	) {
		this.env = env;
		this.platform = platform;
	}

	/** XDG_RUNTIME_DIR first on every platform, then the Windows temp
	 *  base, then the POSIX user runtime dir. */
	path(): string {
		if (this.env.XDG_RUNTIME_DIR) {
			return join(this.env.XDG_RUNTIME_DIR, "pi-pty-host.sock");
		}
		if (this.platform === "win32") {
			const base = this.env.TEMP || this.env.TMP || homedir();
			return join(base, "pi-daemon", "pi-pty-host.sock");
		}
		const uid = typeof process.getuid === "function" ? process.getuid() : 0;
		return join("/run/user", String(uid), "pi-pty-host.sock");
	}
}
