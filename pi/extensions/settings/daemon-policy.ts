/**
 * pi-daemon — the daemon settings rows' policy view.
 *
 * One responsibility: expose the defaults, environment names and bounds the
 * declarations own for the nine rows the daemon service itself reads. Every
 * read goes through the shared resolver, so this class keeps no value or
 * bound of its own.
 */

import { DAEMON_SETTINGS, declaration } from "./declarations.ts";
import { SettingResolver } from "./setting-source.ts";

const OWNED = DAEMON_SETTINGS.filter((spec) => spec.service !== undefined);

/** The rows the daemon service owns; the rest belong to the extension. */
export const DAEMON_IDS = OWNED.map((spec) => spec.id);

export type DaemonKey = string;

const RESOLVER = new SettingResolver(OWNED);

export class DaemonPolicy {
	/** No artifact this daemon owns may outlive a week. */
	static readonly STORE_RETENTION_MAX_HOURS =
		declaration("gcIdleHours").max!;

	static readonly DEFAULTS = Object.freeze(
		Object.fromEntries(OWNED.map((spec) => [spec.id, spec.defaultValue])),
	) as Record<DaemonKey, boolean | number>;

	static readonly ENV = Object.freeze(
		Object.fromEntries(OWNED
			.filter((spec) => (spec.env?.length ?? 0) > 0)
			.map((spec) => [spec.id, spec.env![0].name])),
	) as Partial<Record<DaemonKey, string>>;

	static readonly BOUNDS = Object.freeze(
		Object.fromEntries(OWNED
			.filter((spec) => spec.max !== undefined)
			.map((spec) => [spec.id, spec.max])),
	) as Partial<Record<DaemonKey, number>>;

	/** Resolve one owned row through the shared resolver. */
	static resolve(
		key: DaemonKey,
		readSection: () => Record<string, unknown> = () => ({}),
	): { value: unknown; pinned: boolean; pinnedBy?: string } {
		return RESOLVER.resolve(key, readSection);
	}
}
