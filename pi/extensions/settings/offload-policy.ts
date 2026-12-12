/**
 * pi-daemon — effective command-offloading policy.
 *
 * One responsibility: answer whether command offloading is on, resolving
 * `PI_OFFLOAD` and then `piDaemon.offload.enabled` on every decision and
 * never caching either, through the same resolver the dock uses.
 */

import { declaration } from "./declarations.ts";
import { SettingResolver } from "./setting-source.ts";
import { SettingsStore } from "./store.ts";

const RESOLVER = new SettingResolver([declaration("offload.enabled")]);

export class OffloadPolicy {
	static readonly DEFAULTS = Object.freeze({
		enabled: declaration("offload.enabled").defaultValue as boolean,
	} as const);
	static readonly ENV = Object.freeze({
		enabled: declaration("offload.enabled").env![0].name,
	} as const);

	constructor(
		private readonly store: Pick<SettingsStore, "section"> =
			new SettingsStore(),
	) {}

	/** Whether offloading is enabled: `PI_OFFLOAD` (any non-empty value
	 *  other than `off`) then the setting, then enabled. */
	enabled(): boolean {
		return this.resolve().value;
	}

	/** The effective value and whether the environment pinned it. */
	resolve(): { value: boolean; pinned: boolean; pinnedBy?: string } {
		const resolved = RESOLVER.resolve("offload.enabled",
			() => this.store.section());
		return { ...resolved, value: resolved.value as boolean };
	}
}
