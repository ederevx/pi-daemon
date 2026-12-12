/** The settings kit — the settings codec.
 *
 * One responsibility: parse, validate, display, and format one setting
 * value. It owns no defaults and no settings file.
 */

import { delimiter } from "node:path";

import type { SettingKind, SettingRow, SettingSpec } from "./types.ts";

export class SettingCodec {
	/** Parse a submitted or stored value, null when invalid. Numbers
	 *  must be finite and non-negative; text must be non-empty; lists
	 *  split on the platform path separator and drop empty entries. */
	static parse(kind: SettingKind, raw: unknown): unknown {
		if (kind === "flag") return SettingCodec.flag(raw);
		if (kind === "number") return SettingCodec.number(raw);
		if (kind === "text") {
			return typeof raw === "string" && raw !== "" ? raw : null;
		}
		if (typeof raw === "string") {
			const items = raw.split(delimiter).filter(Boolean);
			return items.length > 0 ? items : null;
		}
		if (Array.isArray(raw)) {
			const items = raw.filter(
				(item) => typeof item === "string" && item !== "");
			return items.length > 0 ? items : null;
		}
		return null;
	}

	/** A flag value from a boolean or its accepted text spellings. */
	static flag(raw: unknown): boolean | null {
		if (typeof raw === "boolean") return raw;
		if (typeof raw !== "string") return null;
		const text = raw.trim().toLowerCase();
		if (["1", "true", "yes", "on"].includes(text)) return true;
		if (["0", "false", "no", "off"].includes(text)) return false;
		return null;
	}

	/** A finite, non-negative decimal, or null. */
	static number(raw: unknown): number | null {
		if (typeof raw === "number") {
			return Number.isFinite(raw) && raw >= 0 ? raw : null;
		}
		if (typeof raw !== "string") return null;
		const text = raw.trim();
		if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
			return null;
		}
		const value = Number(text);
		return Number.isFinite(value) && value >= 0 ? value : null;
	}

	/** Whether a parsed value sits inside the optional numeric ceiling. */
	static withinUpperBound(value: unknown, max?: number): boolean {
		return max === undefined || typeof value !== "number" || value <= max;
	}

	/** Validate one raw submission against a spec's kind and upper bound. */
	static validate(
		spec: SettingSpec,
		raw: unknown,
	): { value: unknown } | { error: string } {
		const parsed = spec.format !== undefined
			? spec.format.parse(String(raw))
			: SettingCodec.parse(spec.kind, raw);
		if (parsed === null) {
			return { error: `${spec.label}: ${SettingCodec.hint(spec.kind)}` };
		}
		if (!SettingCodec.withinUpperBound(parsed, spec.max)) {
			return { error: `${spec.label}: enter a value no greater than ` +
				`${spec.max}` };
		}
		if (spec.min !== undefined && typeof parsed === "number"
			&& parsed < spec.min) {
			return { error: `${spec.label}: enter a value of at least ` +
				`${spec.min}` };
		}
		if (spec.floor !== undefined && typeof parsed === "number"
			&& parsed < spec.floor) {
			return { error: `${spec.label}: enter a value of at least ` +
				`${spec.floor}` };
		}
		if (spec.integer && typeof parsed === "number"
			&& !Number.isSafeInteger(parsed)) {
			return { error: `${spec.label}: enter a whole number >= 0` };
		}
		return { value: parsed };
	}

	/** One spec's value as its row shows it. */
	static displaySpec(spec: SettingSpec, value: unknown): string {
		return spec.format !== undefined
			? spec.format.display(value)
			: SettingCodec.display(spec.kind, value);
	}

	/** A parsed value rendered for display (and for the list editor). */
	static display(kind: SettingKind, value: unknown): string {
		if (kind === "flag") return value ? "true" : "false";
		if (kind === "list" && Array.isArray(value)) {
			return value.join(delimiter);
		}
		return String(value);
	}

	/** The validation message for an invalid submission. */
	static hint(kind: SettingKind): string {
		if (kind === "number") return "enter a finite number >= 0";
		if (kind === "text") return "enter a non-empty value";
		if (kind === "list") return `enter paths separated by "${delimiter}"`;
		return "enter true or false";
	}

	/** One row in the fallback listing's single-line layout. */
	static formatRow(row: SettingRow): string {
		return `${row.label}: ${row.description} — current: ${row.value}`;
	}
}
