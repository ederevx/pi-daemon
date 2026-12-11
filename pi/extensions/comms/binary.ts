/**
 * pi-daemon — the agent-comms CLI binary this extension runs.
 *
 * The bundled script ships beside the extension; an installed one and an
 * environment override are the fallbacks.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export class CommsBinary {
	constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

	/** `PI_COMMS_BIN`, else the bundled script, else the installed one. */
	path(): string {
		const override = this.env.PI_COMMS_BIN;
		if (override) return override;
		const bundled = join(
			CommsBinary.moduleDir(), "..", "..", "bin", "pi-comms");
		if (existsSync(bundled)) return bundled;
		return join(this.env.HOME || homedir(), ".local", "bin", "pi-comms");
	}

	private static moduleDir(): string {
		try {
			return dirname(fileURLToPath(import.meta.url));
		} catch {
			return process.cwd();
		}
	}
}
