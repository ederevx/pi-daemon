/**
 * pi-daemon — the daemon settings rows' policy view.
 *
 * One responsibility: expose the defaults, environment names and bounds the
 * declaration owns, and resolve a row through the shared resolver. It keeps
 * no copy of a value or a bound of its own.
 */

import { DAEMON_SETTINGS, declaration } from "./declarations.ts";
import { SettingResolver } from "./setting-source.ts";

const RESOLVER = new SettingResolver(DAEMON_SETTINGS);

export class DaemonPolicy {
	/** No artifact this daemon owns may outlive a week. */
	static readonly STORE_RETENTION_MAX_HOURS =
		declaration("gcIdleHours").max!;

	static readonly DEFAULTS = Object.freeze(
		Object.fromEntries(DAEMON_SETTINGS.map((spec) =>
			[spec.id, spec.defaultValue])) as Record<string, never>,
	);

	static readonly ENV = Object.freeze(
		Object.fromEntries(DAEMON_SETTINGS
			.filter((spec) => spec.env !== undefined)
			.map((spec) => [spec.id, spec.env])) as Record<string, string>,
	);

	static readonly BOUNDS = Object.freeze(
		Object.fromEntries(DAEMON_SETTINGS
			.filter((spec) => spec.max !== undefined)
			.map((spec) => [spec.id, spec.max])) as Record<string, number>,
	);

	/** Resolve one row through the environment, stored value, or default. */
	static resolve(
		key: DaemonKey,
		readStored: () => unknown = () => undefined,
	): { value: unknown; pinned: boolean; pinnedBy?: string } {
		const spec = declaration(key);
		return RESOLVER.resolve(key, () => ({
			[spec.key]: readStored(),
		}));
	}
}

export type DaemonKey = string;
