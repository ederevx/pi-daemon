/**
 * pi-daemon — the identity every agent-comms CLI call acts as.
 *
 * The launch environment names the mailbox this session owns; when it
 * names none, the daemon's session registry supplies the name its launch
 * wrote.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

export class CommsIdentity {
	/** The environment is read per call so a test can redirect it. */
	constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

	/** The identity every command acts as: the one a launch bound this
	 *  session to, else the daemon name it is hosted under. Without it the
	 *  CLI refuses every command, so a session that cannot name itself can
	 *  neither send nor read mail. */
	name(): string {
		return this.env.PI_COMMS_AGENT_ID
			|| this.env.PI_HOSTED_SESSION
			|| this.registered();
	}

	/** The daemon's own name for this session, read from its registry when
	 *  the launch environment names nothing. A session started by `pi-rc`
	 *  carries its session file but not the mailbox name the spawn ledger
	 *  writes, so without this the tools cannot name the agent they act as
	 *  and the CLI refuses every command. */
	private registered(): string {
		const state = this.env.PI_DAEMON_STATE_DIR;
		const mine = this.env.PI_SESSION_FILE;
		if (!state || !mine) return "";
		try {
			const registry = JSON.parse(readFileSync(
				join(state, "sessions", "sessions.json"), "utf8")) as {
					files?: Record<string, string>;
				};
			for (const [name, file] of Object.entries(registry.files ?? {})) {
				if (file === mine) return name;
			}
		} catch {
			// No registry (or no readable one): there is nothing to name with.
		}
		return "";
	}
}
