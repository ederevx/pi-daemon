/** The settings kit — one declaration's source precedence. */

import { SettingCodec } from "./codec.ts";
import { SettingsStore } from "./store.ts";
import type { SettingSpec } from "./types.ts";

/** The effective value and the variable that pinned it, if any. */
export interface ResolvedSetting<T> {
	value: T;
	pinned: boolean;
	pinnedBy?: string;
}

/** Environment, then a legacy environment, then the stored value, then
 *  each legacy stored key, then the default; the floors clamp the result.
 *  Every reader in the extension resolves through this one class. */
export class SettingResolver {
	constructor(private readonly specs: readonly SettingSpec[]) {}

	/** Resolve one row. The section is read at most once, and never when an
	 *  environment variable pins the row. */
	resolve(
		id: string,
		readSection: () => Record<string, unknown> = () => ({}),
	): ResolvedSetting<unknown> {
		const spec = this.spec(id);
		for (const entry of spec.env ?? []) {
			const raw = process.env[entry.name];
			if (raw === undefined || raw === "") continue;
			if (entry.convert !== undefined) {
				const converted = entry.convert(raw);
				if (converted === null || converted === undefined) continue;
				const bounded = SettingResolver.bounded(spec, converted);
				if (bounded !== null) {
					return { value: bounded, pinned: true, pinnedBy: entry.name };
				}
				continue;
			}
			const value = SettingResolver.decode(spec, raw, true,
				entry.divisor);
			if (value !== null) {
				return { value, pinned: true, pinnedBy: entry.name };
			}
		}
		let section: Record<string, unknown> | undefined;
		const read = (): Record<string, unknown> => {
			section ??= readSection();
			return section;
		};
		const stored = SettingsStore.lookup(read(), spec.id);
		const value = stored === undefined || stored === ""
			? null : SettingResolver.decode(spec, stored, false);
		const found = value !== null ? value : SettingResolver.legacy(spec, read());
		const base = found !== null ? found : spec.defaultValue;
		return {
			value: this.clamp(spec, base, read),
			pinned: false,
		};
	}

	/** A declaration by id: a policy asks the resolver, never its own copy. */
	spec(id: string): SettingSpec {
		const spec = this.specs.find((candidate) => candidate.id === id);
		if (spec === undefined) {
			throw new Error(`unknown setting: ${id}`);
		}
		return spec;
	}

	/** One stored value decoded to the row's own type, or null. */
	private static decode(
		spec: SettingSpec,
		raw: unknown,
		fromEnv: boolean,
		divisor?: number,
	): unknown {
		if (spec.envMode === "off-word" && fromEnv && spec.kind === "flag") {
			return String(raw) !== "off";
		}
		const parsed = spec.format !== undefined
			? spec.format.parse(String(raw))
			: SettingCodec.parse(spec.kind, raw);
		if (parsed === null) return null;
		if (divisor !== undefined) {
			// A byte-named variable arrives in a larger unit than the row
			// edits, so it is converted before the row's bounds apply.
			if (typeof parsed !== "number") return null;
			const converted = parsed / divisor;
			if (!Number.isFinite(converted) || converted < 0) return null;
			if (spec.min !== undefined && converted < spec.min) return null;
			return SettingCodec.withinUpperBound(converted, spec.max)
				? converted : null;
		}
		if (spec.integer && typeof parsed === "number"
			&& !Number.isSafeInteger(parsed)) {
			return null;
		}
		if (spec.min !== undefined && typeof parsed === "number"
			&& parsed < spec.min) {
			return null;
		}
		return SettingCodec.withinUpperBound(parsed, spec.max) ? parsed : null;
	}

	/** The first legacy stored key that carries a valid value. */
	private static legacy(
		spec: SettingSpec,
		section: Record<string, unknown>,
	): unknown {
		for (const entry of spec.legacyKeys ?? []) {
			const raw = SettingsStore.lookup(section, entry.key);
			if (raw === undefined || raw === "") continue;
			const value = entry.convert !== undefined
				? SettingResolver.bounded(spec, entry.convert(raw))
				: SettingResolver.decode(spec, raw, false);
			if (value !== null && value !== undefined) return value;
		}
		return null;
	}

	/** A converted legacy value must still satisfy the row's bounds. */
	private static bounded(spec: SettingSpec, value: unknown): unknown {
		const parsed = spec.format !== undefined
			? spec.format.parse(String(value))
			: SettingCodec.parse(spec.kind, value);
		if (parsed === null || typeof parsed !== "number") return parsed;
		if (spec.integer && !Number.isSafeInteger(parsed)) return null;
		if (spec.min !== undefined && parsed < spec.min) return null;
		return SettingCodec.withinUpperBound(parsed, spec.max) ? parsed : null;
	}

	/** Apply the declared floor, and the floor another row sets. */
	private clamp(
		spec: SettingSpec,
		value: unknown,
		readSection: () => Record<string, unknown>,
	): unknown {
		if (typeof value !== "number") return value;
		let floor = spec.floor;
		if (spec.floorOf !== undefined) {
			const other = this.resolve(spec.floorOf, readSection).value;
			if (typeof other === "number") {
				floor = Math.max(floor ?? other, other);
			}
		}
		return floor === undefined ? value : Math.max(value, floor);
	}
}
