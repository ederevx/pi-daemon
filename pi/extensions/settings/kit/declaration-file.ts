/** The settings kit — one declared row file, validated before use. */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { SettingEnv, SettingKind, SettingSpec, SettingsNamespace } from "./types.ts";

const KINDS: readonly SettingKind[] = ["flag", "number", "text", "list"];

/** Stored milliseconds become whole seconds, never shortening a delay. */
export function secondsFromLegacy(raw: unknown): number | null {
	const value = typeof raw === "number" ? raw : Number(raw);
	if (!Number.isFinite(value) || value < 0) return null;
	if (value === 0) return 0;
	const seconds = Math.ceil(value / 1000);
	return Number.isSafeInteger(seconds) ? seconds : null;
}

const CONVERTERS: Record<string, (raw: unknown) => unknown> = {
	secondsFromMs: secondsFromLegacy,
};

interface RawEnv {
	name: string;
	divisor?: number;
}

interface RawSetting {
	id: string;
	label: string;
	description: string;
	kind: SettingKind;
	integer?: boolean;
	default: unknown;
	min?: number;
	max?: number;
	floor?: number;
	floorOf?: string;
	env?: RawEnv[];
	envMode?: "off-word";
	legacyKeys?: { key: string; convert?: string }[];
	service?: { field: string; scale?: number };
}

interface RawFile {
	namespace: SettingsNamespace;
	settings: RawSetting[];
}

const VARIABLE = /^[A-Z][A-Z0-9_]*$/;

export class DeclarationFile {
	/** Read and validate a declaration file; any defect throws. */
	static load(url: URL): {
		namespace: SettingsNamespace;
		settings: readonly SettingSpec[];
	} {
		return DeclarationFile.parse(JSON.parse(
			readFileSync(fileURLToPath(url), "utf8")));
	}

	/** Validate one parsed file; the single rule set both runtimes trust. */
	static parse(raw: unknown): {
		namespace: SettingsNamespace;
		settings: readonly SettingSpec[];
	} {
		const file = raw as RawFile;
		DeclarationFile.check(file);
		return {
			namespace: Object.freeze({ ...file.namespace }),
			settings: Object.freeze(file.settings.map(DeclarationFile.spec)),
		};
	}

	/** Every rule the file must satisfy before either runtime trusts it. */
	private static check(raw: RawFile): void {
		if (!raw.namespace?.key || !raw.namespace?.product) {
			throw new Error("declarations: a namespace key and product are required");
		}
		if (!Array.isArray(raw.settings)) {
			throw new Error("declarations: settings must be a list");
		}
		const ids = new Set<string>();
		const variables = new Set<string>();
		for (const row of raw.settings) {
			if (ids.has(row.id)) {
				throw new Error(`declarations: duplicate id ${row.id}`);
			}
			ids.add(row.id);
			if (!KINDS.includes(row.kind)) {
				throw new Error(`declarations: ${row.id}: unknown kind`);
			}
			for (const entry of row.env ?? []) {
				if (!VARIABLE.test(entry.name)) {
					throw new Error(`declarations: ${row.id}: bad variable ${entry.name}`);
				}
				if (variables.has(entry.name)) {
					throw new Error(`declarations: duplicate variable ${entry.name}`);
				}
				variables.add(entry.name);
				if (entry.divisor !== undefined && !(entry.divisor > 0)) {
					throw new Error(`declarations: ${row.id}: bad divisor`);
				}
			}
			for (const entry of row.legacyKeys ?? []) {
				if (entry.convert !== undefined
					&& CONVERTERS[entry.convert] === undefined) {
					throw new Error(`declarations: ${row.id}: unknown converter ${entry.convert}`);
				}
			}
			if (row.service !== undefined) {
				for (const field of ["legacyKeys", "floor", "floorOf", "envMode"] as const) {
					if (row[field] !== undefined) {
						throw new Error(`declarations: ${row.id}: ${field} is not a service field rule`);
					}
				}
				if (row.service.scale !== undefined && !(row.service.scale > 0)) {
					throw new Error(`declarations: ${row.id}: bad scale`);
				}
			}
			DeclarationFile.within(row);
		}
		for (const row of raw.settings) {
			if (row.floorOf !== undefined && !ids.has(row.floorOf)) {
				throw new Error(`declarations: ${row.id}: unknown floorOf ${row.floorOf}`);
			}
		}
	}

	/** A default must satisfy its own row's bounds. */
	private static within(row: RawSetting): void {
		if (typeof row.default !== "number") return;
		if (row.min !== undefined && row.default < row.min) {
			throw new Error(`declarations: ${row.id}: default below min`);
		}
		if (row.max !== undefined && row.default > row.max) {
			throw new Error(`declarations: ${row.id}: default above max`);
		}
		if (row.integer && !Number.isSafeInteger(row.default)) {
			throw new Error(`declarations: ${row.id}: default is not whole`);
		}
	}

	/** A validated row in the shape the dock and the policies use. */
	private static spec(row: RawSetting): SettingSpec {
		const env = (row.env ?? []).map((entry): SettingEnv => ({
			name: entry.name,
			...(entry.divisor === undefined ? {} : { divisor: entry.divisor }),
		}));
		const legacyKeys = row.legacyKeys?.map((entry) => ({
			key: entry.key,
			...(entry.convert === undefined
				? {} : { convert: CONVERTERS[entry.convert] }),
		}));
		return Object.freeze({
			id: row.id,
			label: row.label,
			description: row.description,
			kind: row.kind,
			defaultValue: row.default,
			...(row.integer ? { integer: true } : {}),
			...(env.length > 0 ? { env } : {}),
			...(row.min === undefined ? {} : { min: row.min }),
			...(row.max === undefined ? {} : { max: row.max }),
			...(row.floor === undefined ? {} : { floor: row.floor }),
			...(row.floorOf === undefined ? {} : { floorOf: row.floorOf }),
			...(row.envMode === undefined ? {} : { envMode: row.envMode }),
			...(legacyKeys === undefined ? {} : { legacyKeys }),
			...(row.service === undefined ? {} : {
				service: Object.freeze({
					field: row.service.field,
					...(row.service.scale === undefined ? {} : { scale: row.service.scale }),
				}),
			}),
		}) as SettingSpec;
	}
}
