/**
 * pi-daemon — effective remote-work policy.
 *
 * One responsibility: answer whether remote work is refused, resolving
 * `PI_REMOTE_GUARD`, then `piDaemon.remoteGuard.enabled`, then enabled on
 * every decision and never caching either. A local file transfer stays
 * allowed because copying artifacts is not remote work; an interactive
 * ssh leaving this host is transport for artifacts, not for work.
 */

import { FlagPolicy } from "./flag-policy.ts";
import type { ResolvedSetting } from "./setting-source.ts";
import { SettingsStore } from "./store.ts";

export class RemotePolicy {
	static readonly DEFAULTS = Object.freeze({ enabled: true } as const);
	static readonly ENV = Object.freeze({
		enabled: "PI_REMOTE_GUARD",
	} as const);

	private readonly flag: FlagPolicy;

	constructor(
		store: Pick<SettingsStore, "section"> = new SettingsStore(),
	) {
		this.flag = new FlagPolicy(store, {
			env: RemotePolicy.ENV.enabled,
			section: "remoteGuard",
			fallback: RemotePolicy.DEFAULTS.enabled,
		});
	}

	/** Whether the guard is enabled: `PI_REMOTE_GUARD` (an accepted
	 *  on/off spelling) then the setting, then enabled. */
	enabled(): boolean {
		return this.flag.enabled();
	}

	/** The effective value and whether the environment pinned it. */
	resolve(): ResolvedSetting<boolean> {
		return this.flag.resolve();
	}
}
