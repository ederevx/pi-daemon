/**
 * pi-daemon — effective delegation-gate policy.
 *
 * One responsibility: answer whether the delegation gate is on, how much
 * growth one assessment covers, how much of the window counts as large, and
 * whether this session was itself launched by `comms_spawn`, resolving the
 * environment, then the `piDaemon.delegation` setting, then the built-in
 * default on every decision and never caching any of it.
 */

import { SettingsStore } from "./store.ts";

export class DelegationPolicy {
	/** A policy choice, not a measurement: the share of the window one
	 *  assessment covers. The settings row reads the same default. */
	static readonly BAND_PERCENT = 10;
	/** A policy choice: the share of the window in use from which a task
	 *  counts as large enough to split. */
	static readonly LARGE_PERCENT = 25;
	static readonly MAX_PERCENT = 100;

	constructor(
		private readonly store: Pick<SettingsStore, "section"> =
			new SettingsStore(),
	) {}

	/** Whether the gate runs: `PI_DELEGATION_GATE` (any non-empty value
	 *  other than `off`) then the setting, then enabled. */
	enabled(): boolean {
		const env = process.env.PI_DELEGATION_GATE;
		if (env !== undefined && env !== "") return env !== "off";
		const value = this.settings().enabled;
		return typeof value === "boolean" ? value : true;
	}

	/** The share of the model's window one assessment covers; 0 stops
	 *  re-assessment by size. */
	bandPercent(): number {
		return this.percent("PI_DELEGATION_BAND_PERCENT", "bandPercent",
			DelegationPolicy.BAND_PERCENT);
	}

	/** The share of the model's window in use at which a task counts as
	 *  large; 0 counts every measured task as large. */
	largePercent(): number {
		return this.percent("PI_DELEGATION_LARGE_PERCENT", "largePercent",
			DelegationPolicy.LARGE_PERCENT);
	}

	/** One percentage: the environment, then the setting, then `fallback`. */
	private percent(env: string, key: string, fallback: number): number {
		for (const raw of [process.env[env], this.settings()[key]]) {
			if (raw === undefined || raw === null || raw === ""
				|| typeof raw === "boolean") continue;
			const value = Number(raw);
			if (Number.isFinite(value) && value >= 0
				&& value <= DelegationPolicy.MAX_PERCENT) return value;
		}
		return fallback;
	}

	/** Whether `comms_spawn` launched this session: comms/spawn_ledger.py
	 *  owns the variable name and a client cannot set it. */
	spawned(): boolean {
		return Boolean(process.env.PI_COMMS_SPAWN_ID);
	}

	/** The `delegation` setting object, {} when absent or malformed. */
	private settings(): Record<string, unknown> {
		const value = this.store.section().delegation;
		return value && typeof value === "object" && !Array.isArray(value)
			? value as Record<string, unknown> : {};
	}
}
