/**
 * pi-daemon — effective delegation-gate policy.
 *
 * One responsibility: answer whether the delegation gate is on, how much
 * growth one assessment covers, how much of the window counts as large, and
 * whether this session was itself launched by `comms_spawn`. Every value is
 * resolved through the shared resolver over the declarations.
 */

import { declaration } from "./declarations.ts";
import { SettingResolver } from "./setting-source.ts";
import { SettingsStore } from "./store.ts";

const RESOLVER = new SettingResolver([
	declaration("delegation.enabled"),
	declaration("delegation.bandPercent"),
	declaration("delegation.largePercent"),
]);

export class DelegationPolicy {
	static readonly DEFAULTS = Object.freeze({
		enabled: declaration("delegation.enabled").defaultValue as boolean,
		bandPercent:
			declaration("delegation.bandPercent").defaultValue as number,
		largePercent:
			declaration("delegation.largePercent").defaultValue as number,
	} as const);

	static readonly ENV = Object.freeze({
		enabled: declaration("delegation.enabled").env![0].name,
		bandPercent: declaration("delegation.bandPercent").env![0].name,
		largePercent: declaration("delegation.largePercent").env![0].name,
	} as const);

	static readonly BOUNDS = Object.freeze({
		maxPercent: declaration("delegation.bandPercent").max!,
	} as const);

	static readonly BAND_PERCENT = DelegationPolicy.DEFAULTS.bandPercent;
	static readonly LARGE_PERCENT = DelegationPolicy.DEFAULTS.largePercent;
	static readonly MAX_PERCENT = DelegationPolicy.BOUNDS.maxPercent;

	constructor(
		private readonly store: Pick<SettingsStore, "section"> =
			new SettingsStore(),
	) {}

	/** Whether the gate runs. */
	enabled(): boolean {
		return this.resolveEnabled().value;
	}

	/** The effective enabled value, pinned when the environment set it. */
	resolveEnabled(
		readSection: () => Record<string, unknown> =
			() => this.store.section(),
	): { value: boolean; pinned: boolean; pinnedBy?: string } {
		const resolved = RESOLVER.resolve("delegation.enabled", readSection);
		return { ...resolved, value: resolved.value as boolean };
	}

	/** The share of the model's window one assessment covers. */
	bandPercent(): number {
		return this.resolveBand().value;
	}

	/** The share of the model's window in use at which a task is large. */
	largePercent(): number {
		return this.resolveLarge().value;
	}

	/** The band row, pinned when the environment set it. */
	resolveBand(
		readSection: () => Record<string, unknown> =
			() => this.store.section(),
	): { value: number; pinned: boolean; pinnedBy?: string } {
		const resolved = RESOLVER.resolve(
			"delegation.bandPercent", readSection);
		return { ...resolved, value: resolved.value as number };
	}

	/** The large-task row, pinned when the environment set it. */
	resolveLarge(
		readSection: () => Record<string, unknown> =
			() => this.store.section(),
	): { value: number; pinned: boolean; pinnedBy?: string } {
		const resolved = RESOLVER.resolve(
			"delegation.largePercent", readSection);
		return { ...resolved, value: resolved.value as number };
	}

	/** Whether `comms_spawn` launched this session: comms/spawn_ledger.py
	 *  owns the variable name and a client cannot set it. */
	spawned(): boolean {
		return Boolean(process.env.PI_COMMS_SPAWN_ID);
	}
}
