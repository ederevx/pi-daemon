import { homedir } from "node:os";
import { join } from "node:path";

/** Owns where the installed launchers and the daemon's state live. */
export class RuntimeLayout {
	private readonly platform: string;

	constructor(platform: string = process.platform) {
		this.platform = platform;
	}

	/** pi-rc: always the installed launcher, which selects the active
	 *  generation from the installer's manifest. */
	piRc(): string {
		return this.launcher("pi-rc");
	}

	/** The daemon entry: the installed launcher for the same reason. */
	daemon(): string {
		return this.launcher("pi-daemon");
	}

	/** The daemon's state home for the log path, mirroring RuntimeLayout. */
	stateHome(): string {
		if (process.env.XDG_STATE_HOME) return process.env.XDG_STATE_HOME;
		if (this.platform === "win32") {
			return process.env.LOCALAPPDATA || homedir();
		}
		return join(process.env.HOME || homedir(), ".local", "state");
	}

	/** The fixed state root, whatever the hosting daemon publishes. */
	legacyStateDir(): string {
		return join(this.stateHome(), "pi-pty-host");
	}

	/** The state root this session's daemon publishes. The service passes
	 *  PI_DAEMON_STATE_DIR to every child it starts, so a hosted session
	 *  reads the root of the daemon hosting it rather than assuming where
	 *  that daemon keeps its state; the legacy path is the fallback for the
	 *  daemon that never set the variable. */
	stateDir(): string {
		return process.env.PI_DAEMON_STATE_DIR || this.legacyStateDir();
	}

	/** The reload-diff stamp the daemon writes before an in-place reload. */
	extensionsDiff(): string {
		return join(this.legacyStateDir(), "extensions-diff.json");
	}

	/** The directory the daemon leaves this session's reload requests in,
	 *  mirroring the service's SessionReload (state root/extensions-reload/
	 *  <name>/<round>.json: each round writes its own file, so a delayed
	 *  consumer can never take a later round's request). Empty outside
	 *  hosting: only hosted sessions are ever signaled. */
	reloadSignalDir(session: string = process.env.PI_HOSTED_SESSION || ""): string {
		if (!session) return "";
		return join(this.stateDir(), "extensions-reload", session);
	}

	/** The daemon's per-session GC reap-request file. Empty outside
	 *  hosting: only hosted sessions are ever asked. The daemon writes it
	 *  under the state root it passes to every child
	 *  (PI_DAEMON_STATE_DIR), not under the legacy agent-wide state home,
	 *  so an older extension watching the retired location can never
	 *  answer a new request. */
	gcReapRequest(session: string = process.env.PI_HOSTED_SESSION || ""): string {
		if (!session) return "";
		return join(this.stateDir(), "reap-offers", `${session}.json`);
	}

	private launcher(name: string): string {
		return join(process.env.HOME || homedir(), ".local", "bin", name);
	}
}

/** pi-rc: the installed launcher for the current environment. */
export function resolvePiRc(): string {
	return new RuntimeLayout().piRc();
}

/** The daemon's state home for the log path, mirroring RuntimeLayout. */
export function stateHome(platform: string = process.platform): string {
	return new RuntimeLayout(platform).stateHome();
}

/** The reload-request directory for one hosted session. */
export function reloadSignalDir(
	session: string = process.env.PI_HOSTED_SESSION || "",
	platform: string = process.platform,
): string {
	return new RuntimeLayout(platform).reloadSignalDir(session);
}
