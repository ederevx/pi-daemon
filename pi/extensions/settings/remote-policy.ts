/**
 * pi-daemon — effective remote-work policy.
 *
 * One responsibility: answer whether remote work is refused, resolving
 * `PI_REMOTE_GUARD`, then `piDaemon.remoteGuard.enabled`, then enabled on
 * every decision and never caching either. A local file transfer stays
 * allowed because copying artifacts is not remote work.
 */

import { declaration } from "./declarations.ts";
import { SettingResolver } from "./setting-source.ts";
import { SettingsStore } from "./store.ts";

const RESOLVER = new SettingResolver([declaration("remoteGuard.enabled")]);

export class RemotePolicy {
	static readonly DEFAULTS = Object.freeze({
		enabled: declaration("remoteGuard.enabled").defaultValue as boolean,
	} as const);
	static readonly ENV = Object.freeze({
		enabled: declaration("remoteGuard.enabled").env![0].name,
	} as const);

	constructor(
		private readonly store: Pick<SettingsStore, "section"> =
			new SettingsStore(),
	) {}

	/** Whether the guard is enabled. */
	enabled(): boolean {
		return this.resolve().value;
	}

	/** The effective value and whether the environment pinned it. */
	resolve(): { value: boolean; pinned: boolean; pinnedBy?: string } {
		const resolved = RESOLVER.resolve("remoteGuard.enabled",
			() => this.store.section());
		return { ...resolved, value: resolved.value as boolean };
	}
}
