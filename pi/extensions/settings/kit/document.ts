/** The settings kit — the settings document.
 *
 * One responsibility: resolve the settings file, read and parse it, and
 * replace it atomically. A file that is not valid settings JSON is reported
 * as unreadable and never overwritten.
 */

import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export class SettingsDocument {
	/** The settings file path, resolved now (honors PI_CODING_AGENT_DIR). */
	path(): string {
		const root = process.env.PI_CODING_AGENT_DIR
			|| join(homedir(), ".pi", "agent");
		return join(root, "settings.json");
	}

	/** The parsed settings object, {} when absent, null when unreadable. */
	load(file: string): Record<string, unknown> | null {
		if (!existsSync(file)) return {};
		try {
			const parsed = JSON.parse(readFileSync(file, "utf8"));
			if (!parsed || typeof parsed !== "object" ||
				Array.isArray(parsed)) {
				return null;
			}
			return parsed as Record<string, unknown>;
		} catch {
			return null;
		}
	}

	/** Atomic write: a uniquely named sibling temporary renamed over the
	 *  original, so a reader never sees a partial file. A replacement that
	 *  cannot land is reported and the temporary discarded: the original
	 *  is never deleted to make room for a write that may still fail. */
	save(file: string, settings: Record<string, unknown>): void {
		const dir = dirname(file);
		mkdirSync(dir, { recursive: true });
		const tmp = join(dir,
			`settings.json.tmp-${process.pid}-${randomUUID()}`);
		const mode = existsSync(file) ? statSync(file).mode : undefined;
		try {
			writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n",
				{ flag: "wx" });
			if (mode !== undefined) chmodSync(tmp, mode);
			renameSync(tmp, file);
		} catch (error) {
			this.discard(tmp);
			throw error;
		}
	}

	/** Remove a temporary that never became the target. */
	private discard(tmp: string): void {
		try {
			unlinkSync(tmp);
		} catch {
			// Nothing to remove: the write never created it.
		}
	}
}
