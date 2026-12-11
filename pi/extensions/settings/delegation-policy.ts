/**
 * pi-daemon — effective delegation-gate policy.
 *
 * One responsibility: answer whether the delegation gate is on, how much
 * growth one assessment covers, how much of the window counts as large, and
 * whether this session was itself launched by `comms_spawn`, resolving the
 * environment, then the `piDaemon.delegation` setting, then the frozen
 * default on every decision and never caching any of it.
 */

import { FlagPolicy } from "./flag-policy.ts";
import { SettingCodec } from "./codec.ts";
import { SettingSource, type ResolvedSetting } from "./setting-source.ts";
import { SettingsStore } from "./store.ts";

export class DelegationPolicy {
	static readonly DEFAULTS = Object.freeze({
		enabled: true,
		bandPercent: 10,
		largePercent: 25,
	} as const);

	static readonly ENV = Object.freeze({
		enabled: "PI_DELEGATION_GATE",
		bandPercent: "PI_DELEGATION_BAND_PERCENT",
		largePercent: "PI_DELEGATION_LARGE_PERCENT",
	} as const);

	static readonly BOUNDS = Object.freeze({ maxPercent: 100 } as const);

	/** A policy choice, not a measurement: the share of the window one
	 *  assessment covers. The settings row reads the same default. */
	static readonly BAND_PERCENT = DelegationPolicy.DEFAULTS.bandPercent;
	/** A policy choice: the share of the window in use from which a task
	 *  counts as large enough to split. */
	static readonly LARGE_PERCENT = DelegationPolicy.DEFAULTS.largePercent;
	static readonly MAX_PERCENT = DelegationPolicy.BOUNDS.maxPercent;

	private readonly flag: FlagPolicy;

	constructor(
		private readonly store: Pick<SettingsStore, "section"> =
			new SettingsStore(),
	) {
		this.flag = new FlagPolicy(store, {
			env: DelegationPolicy.ENV.enabled,
			section: "delegation",
			fallback: DelegationPolicy.DEFAULTS.enabled,
		});
	}

	/** Whether the gate runs: `PI_DELEGATION_GATE` (any non-empty value
	 *  other than `off`) then the setting, then enabled. */
	enabled(): boolean {
		return this.flag.enabled();
	}

	/** The dock's permissive flag spellings. */
	resolveEnabled(
		readStored?: () => unknown,
		decodeStored?: (raw: unknown) => boolean | null,
	): ResolvedSetting<boolean> {
		return this.flag.resolve(decodeStored, readStored);
	}

	/** The share of the model's window one assessment covers; 0 stops
	 *  re-assessment by size. */
	bandPercent(): number {
		return this.percent("bandPercent",
			DelegationPolicy.BAND_PERCENT);
	}

	/** The share of the model's window in use at which a task counts as
	 *  large; 0 counts every measured task as large. */
	largePercent(): number {
		return this.percent("largePercent",
			DelegationPolicy.LARGE_PERCENT);
	}

	/** The dock's band resolution for one read of the stored section. */
	resolveBand(readStored: () => unknown): ResolvedSetting<number> {
		return this.resolvePercent("bandPercent", readStored,
			DelegationPolicy.BAND_PERCENT);
	}

	/** The dock's large-task resolution for one read of the section. */
	resolveLarge(readStored: () => unknown): ResolvedSetting<number> {
		return this.resolvePercent("largePercent", readStored,
			DelegationPolicy.LARGE_PERCENT);
	}

	/** Whether `comms_spawn` launched this session: comms/spawn_ledger.py
	 *  owns the variable name and a client cannot set it. */
	spawned(): boolean {
		return Boolean(process.env.PI_COMMS_SPAWN_ID);
	}

	/** One percentage: the environment, then the setting, then `fallback`. */
	private percent(
		key: "bandPercent" | "largePercent",
		fallback: number,
	): number {
		const env = process.env[DelegationPolicy.ENV[key]];
		const stored = this.settings()[key];
		const decode = (raw: unknown): number | null =>
			this.percentValue(raw);
		return SettingSource.resolveCandidates(env, () => stored, fallback,
			decode, decode).value;
	}

	/** One dock percentage through SettingSource's precedence. */
	private resolvePercent(
		key: "bandPercent" | "largePercent",
		readStored: () => unknown,
		fallback: number,
	): ResolvedSetting<number> {
		const decode = (raw: unknown): number | null =>
			this.percentValue(raw);
		return SettingSource.resolve(
			DelegationPolicy.ENV[key],
			readStored,
			fallback,
			decode,
			decode,
		);
	}

	/** A bounded percentage, or null for a Boolean, blank or over-limit. */
	private percentValue(raw: unknown): number | null {
		if (raw === undefined || raw === null || raw === ""
			|| typeof raw === "boolean") return null;
		const value = SettingCodec.number(raw);
		return value !== null
			&& SettingCodec.withinUpperBound(value,
				DelegationPolicy.MAX_PERCENT) ? value : null;
	}

	/** The `delegation` setting object, {} when absent or malformed. */
	private settings(): Record<string, unknown> {
		const value = this.store.section().delegation;
		return value && typeof value === "object" && !Array.isArray(value)
			? value as Record<string, unknown> : {};
	}
}
