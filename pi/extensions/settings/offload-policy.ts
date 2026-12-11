/**
 * pi-daemon — effective command-offloading policy.
 *
 * One responsibility: answer whether command offloading is on, resolving
 * `PI_OFFLOAD` and then the `piDaemon.offload.enabled` setting on every
 * decision and never caching either. The offload backend and the
 * onboarding gate are separate extensions, so they must not disagree
 * about a setting that changed after one of them read it; a cached copy
 * in a module they both import cannot make that guarantee.
 */

import { FlagPolicy } from "./flag-policy.ts";
import { SettingsStore } from "./store.ts";

export class OffloadPolicy {
	static readonly DEFAULTS = Object.freeze({ enabled: true } as const);
	static readonly ENV = Object.freeze({ enabled: "PI_OFFLOAD" } as const);

	private readonly flag: FlagPolicy;

	constructor(
		store: Pick<SettingsStore, "section"> = new SettingsStore(),
	) {
		this.flag = new FlagPolicy(store, {
			env: OffloadPolicy.ENV.enabled,
			section: "offload",
			fallback: OffloadPolicy.DEFAULTS.enabled,
		});
	}

	/** Whether offloading is enabled: `PI_OFFLOAD` (any non-empty value
	 *  other than `off`) then the setting, then enabled. */
	enabled(): boolean {
		return this.flag.enabled();
	}

	/** The dock's permissive flag spellings. */
	resolve(
		readStored?: () => unknown,
		decodeStored?: (raw: unknown) => boolean | null,
	) {
		return this.flag.resolve(decodeStored, readStored);
	}
}
