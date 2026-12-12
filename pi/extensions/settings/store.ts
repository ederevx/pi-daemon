/**
 * pi-daemon — settings file store.
 *
 * One responsibility: own the `piDaemon` namespace of pi's settings.json,
 * using SettingsDocument for path, parse and atomic replacement. The agent
 * directory is resolved per call (never cached), so tests and one-off runs
 * can redirect it through PI_CODING_AGENT_DIR.
 */

import { DAEMON_SETTINGS, PI_DAEMON_NAMESPACE } from "./declarations.ts";
import { SettingsDocument } from "./document.ts";

/** The top-level settings namespace this store owns. */
export const DAEMON_NAMESPACE = PI_DAEMON_NAMESPACE.key;

export class SettingsStore {
	private readonly document = new SettingsDocument();

	constructor(private readonly namespace: string = DAEMON_NAMESPACE) {}

	/** The settings file path, resolved now (honors PI_CODING_AGENT_DIR). */
	path(): string {
		return this.document.path();
	}

	/** The parsed settings object, {} when absent, null when unreadable. */
	load(file: string = this.path()): Record<string, unknown> | null {
		return this.document.load(file);
	}

	/** The `piDaemon` section, {} when absent or unreadable. */
	section(): Record<string, unknown> {
		const settings = this.load();
		const value = settings ? settings[this.namespace] : undefined;
		return value && typeof value === "object" && !Array.isArray(value)
			? value as Record<string, unknown> : {};
	}

	/** Set one key, dotted for nested objects, preserving every other
	 *  key. Throws, writing nothing, when the file cannot be parsed. */
	set(keyPath: string, value: unknown): void {
		const file = this.path();
		const settings = this.loadForWrite(file);
		const keys = keyPath.split(".");
		let cursor = SettingsStore.ensureObject(settings, this.namespace);
		for (let index = 0; index < keys.length - 1; index++) {
			cursor = SettingsStore.ensureObject(cursor, keys[index]);
		}
		cursor[keys[keys.length - 1]] = value;
		SettingsStore.canonicalize(settings);
		this.document.save(file, settings);
	}

	/** Convert recognized legacy duration spellings in the daemon section
	 *  to their declared unit, keeping a valid canonical value authoritative
	 *  and removing the alias it replaced. Unrelated data is untouched. */
	static canonicalize(settings: Record<string, unknown>): void {
		const daemon = settings[DAEMON_NAMESPACE];
		if (!daemon || typeof daemon !== "object" || Array.isArray(daemon)) {
			return;
		}
		const section = daemon as Record<string, unknown>;
		for (const spec of DAEMON_SETTINGS) {
			for (const entry of spec.legacyKeys ?? []) {
				const legacy = SettingsStore.lookup(section, entry.key);
				if (legacy === undefined || legacy === "") continue;
				const converted = entry.convert !== undefined
					? entry.convert(legacy) : legacy;
				if (converted === null || converted === undefined) continue;
				if (SettingsStore.lookup(section, spec.id) === undefined) {
					SettingsStore.assign(section, spec.id, converted);
				}
				SettingsStore.remove(section, entry.key);
			}
		}
	}

	/** Delete the whole `piDaemon` namespace, preserving every other
	 *  top-level key, the file mode, and the atomic write path. Throws,
	 *  writing nothing, when the file cannot be parsed. */
	reset(): void {
		const file = this.path();
		const settings = this.loadForWrite(file);
		delete settings[this.namespace];
		this.document.save(file, settings);
	}

	/** The named child object, replaced when absent or not an object. */
	private static ensureObject(
		parent: Record<string, unknown>,
		key: string,
	): Record<string, unknown> {
		const value = parent[key];
		const child = value && typeof value === "object"
			&& !Array.isArray(value)
			? value as Record<string, unknown> : {};
		parent[key] = child;
		return child;
	}

	/** Read the document for a write, refusing an unreadable file. */
	private loadForWrite(file: string): Record<string, unknown> {
		const settings = this.load(file);
		if (settings === null) {
			throw new Error(`${file} is not valid settings JSON; ` +
				"refusing to overwrite it");
		}
		return settings;
	}

	/** Read a dotted key out of a nested object. */
	static lookup(
		section: Record<string, unknown>,
		key: string,
	): unknown {
		let cursor: unknown = section;
		for (const part of key.split(".")) {
			if (!cursor || typeof cursor !== "object" ||
				Array.isArray(cursor)) {
				return undefined;
			}
			cursor = (cursor as Record<string, unknown>)[part];
		}
		return cursor;
	}

	/** Write a dotted key, creating only the objects the path needs. */
	private static assign(
		section: Record<string, unknown>,
		key: string,
		value: unknown,
	): void {
		const parts = key.split(".");
		let cursor = section;
		for (const part of parts.slice(0, -1)) {
			cursor = SettingsStore.ensureObject(cursor, part);
		}
		cursor[parts[parts.length - 1]] = value;
	}

	/** Remove a dotted key's leaf, keeping the objects that held it. */
	private static remove(
		section: Record<string, unknown>,
		key: string,
	): void {
		const parts = key.split(".");
		let cursor = section;
		for (const part of parts.slice(0, -1)) {
			const child = cursor[part];
			if (!child || typeof child !== "object" || Array.isArray(child)) {
				return;
			}
			cursor = child as Record<string, unknown>;
		}
		delete cursor[parts[parts.length - 1]];
	}
}
