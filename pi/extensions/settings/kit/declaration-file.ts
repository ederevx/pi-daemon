/** The settings kit — one declared row file, validated before use. */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type {
	SettingEnv, SettingKind, SettingRegistry, SettingSpec,
	SettingsNamespace,
} from "./types.ts";

/** The kit's own registry; a repository adds its converters and formats. */
export const KIT_REGISTRY: SettingRegistry = Object.freeze({
	converters: Object.freeze({
		secondsFromMs: (raw: unknown) => DeclarationFile.secondsFromLegacy(raw),
	}),
	formats: Object.freeze({}),
});

interface RawEnv {
	name: string;
	divisor?: number;
	convert?: string;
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
	format?: string;
	group?: string;
	rationale?: string;
}

interface RawGroup {
	id: string;
	label: string;
	description: string;
}

interface RawFile {
	namespace: SettingsNamespace;
	settings: RawSetting[];
	groups?: RawGroup[];
}

const VARIABLE = /^[A-Z][A-Z0-9_]*$/;

export class DeclarationFile {
	private static readonly KINDS: readonly SettingKind[] = [
		"flag", "number", "text", "list"];

	/** Stored milliseconds become whole seconds, never shortening a delay. */
	static secondsFromLegacy(raw: unknown): number | null {
		const value = typeof raw === "number" ? raw : Number(raw);
		if (!Number.isFinite(value) || value < 0) return null;
		if (value === 0) return 0;
		const seconds = Math.ceil(value / 1000);
		return Number.isSafeInteger(seconds) ? seconds : null;
	}
	/** Read and validate a declaration file; any defect throws. */
	static load(url: URL, registry: SettingRegistry = KIT_REGISTRY): {
		namespace: SettingsNamespace;
		settings: readonly SettingSpec[];
		groups: readonly RawGroup[];
	} {
		return DeclarationFile.parse(JSON.parse(
			readFileSync(fileURLToPath(url), "utf8")), registry);
	}

	/** Validate one parsed file; the single rule set both runtimes trust. */
	static parse(raw: unknown, registry: SettingRegistry = KIT_REGISTRY): {
		namespace: SettingsNamespace;
		settings: readonly SettingSpec[];
		groups: readonly RawGroup[];
	} {
		const file = raw as RawFile;
		DeclarationFile.check(file, registry);
		return {
			namespace: Object.freeze({ ...file.namespace }),
			settings: Object.freeze(file.settings.map(
				(row) => DeclarationFile.spec(row, registry))),
			groups: Object.freeze((file.groups ?? []).map(
				(group) => Object.freeze({ ...group }))),
		};
	}

	/** Every rule the file must satisfy before either runtime trusts it. */
	private static check(raw: RawFile, registry: SettingRegistry): void {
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
			if (!DeclarationFile.KINDS.includes(row.kind)) {
				throw new Error(`declarations: ${row.id}: unknown kind`);
			}
			for (const entry of row.env ?? []) {
				if (entry.convert !== undefined && entry.divisor !== undefined) {
					throw new Error(`declarations: ${row.id}: divisor and convert are exclusive`);
				}
				if (entry.divisor !== undefined && row.kind !== "number") {
					throw new Error(`declarations: ${row.id}: a divisor is for number rows`);
				}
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
			for (const entry of row.env ?? []) {
				if (entry.convert !== undefined
					&& registry.converters[entry.convert] === undefined) {
					throw new Error(`declarations: ${row.id}: unknown converter ${entry.convert}`);
				}
			}
			for (const entry of row.legacyKeys ?? []) {
				if (entry.convert !== undefined
					&& registry.converters[entry.convert] === undefined) {
					throw new Error(`declarations: ${row.id}: unknown converter ${entry.convert}`);
				}
			}
			if (row.format !== undefined) {
				if (row.kind !== "text") {
					throw new Error(`declarations: ${row.id}: a format is for text rows`);
				}
				if (registry.formats[row.format] === undefined) {
					throw new Error(`declarations: ${row.id}: unknown format ${row.format}`);
				}
			}
			if (row.envMode !== undefined && row.kind !== "flag") {
				throw new Error(`declarations: ${row.id}: envMode is for flags`);
			}
			if (row.service !== undefined) {
				if (row.format !== undefined
					|| (row.env ?? []).some((entry) => entry.convert !== undefined)) {
					throw new Error(`declarations: ${row.id}: service rows cannot use a format or converter`);
				}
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
		const groups = new Set<string>();
		for (const group of raw.groups ?? []) {
			if (groups.has(group.id)) {
				throw new Error(`declarations: duplicate group ${group.id}`);
			}
			if (group.id === "restoreDefaults" || ids.has(group.id)) {
				throw new Error(`declarations: group ${group.id} collides with a row id`);
			}
			groups.add(group.id);
		}
		const members = new Map<string, number>();
		for (const row of raw.settings) {
			if (row.group !== undefined) {
				members.set(row.group, (members.get(row.group) ?? 0) + 1);
			}
			if (row.id === "restoreDefaults") {
				throw new Error("declarations: restoreDefaults is reserved");
			}
			DeclarationFile.kind(row);
		}
		for (const group of raw.groups ?? []) {
			if ((members.get(group.id) ?? 0) === 0) {
				throw new Error(`declarations: group ${group.id} has no members`);
			}
		}
		for (const row of raw.settings) {
			if (row.floorOf !== undefined && !ids.has(row.floorOf)) {
				throw new Error(`declarations: ${row.id}: unknown floorOf ${row.floorOf}`);
			}
			if (row.group !== undefined && !groups.has(row.group)) {
				throw new Error(`declarations: ${row.id}: unknown group ${row.group}`);
			}
		}
	}

	/** A default matches its kind and, for a format row, parses. */
	private static kind(row: RawSetting): void {
		if (row.kind === "flag") {
			if (typeof row.default !== "boolean") {
				throw new Error(`declarations: ${row.id}: a flag default is boolean`);
			}
			return;
		}
		if (row.kind === "number") {
			if (typeof row.default !== "number" || !Number.isFinite(row.default)
				|| row.default < 0) {
				throw new Error(`declarations: ${row.id}: a number default is finite and >= 0`);
			}
			return;
		}
		if (row.kind === "text") {
			if (typeof row.default !== "string" || row.default === "") {
				throw new Error(`declarations: ${row.id}: a text default is non-empty`);
			}
			return;
		}
		if (!Array.isArray(row.default)
			|| row.default.some((item) => typeof item !== "string")) {
			throw new Error(`declarations: ${row.id}: a list default is strings`);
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
	private static spec(row: RawSetting, registry: SettingRegistry): SettingSpec {
		const env = (row.env ?? []).map((entry): SettingEnv => ({
			name: entry.name,
			...(entry.divisor === undefined ? {} : { divisor: entry.divisor }),
			...(entry.convert === undefined
				? {} : { convert: registry.converters[entry.convert] }),
		}));
		const legacyKeys = row.legacyKeys?.map((entry) => ({
			key: entry.key,
			...(entry.convert === undefined
				? {} : { convert: registry.converters[entry.convert] }),
		}));
		const format = row.format === undefined
			? undefined : registry.formats[row.format];
		const defaultValue = format !== undefined
			? format.parse(String(row.default)) : row.default;
		if (format !== undefined && defaultValue === null) {
			throw new Error(`declarations: ${row.id}: the default does not parse`);
		}
		return Object.freeze({
			id: row.id,
			label: row.label,
			description: row.description,
			kind: row.kind,
			defaultValue,
			...(row.integer ? { integer: true } : {}),
			...(env.length > 0 ? { env } : {}),
			...(row.min === undefined ? {} : { min: row.min }),
			...(row.max === undefined ? {} : { max: row.max }),
			...(row.floor === undefined ? {} : { floor: row.floor }),
			...(row.floorOf === undefined ? {} : { floorOf: row.floorOf }),
			...(row.envMode === undefined ? {} : { envMode: row.envMode }),
			...(legacyKeys === undefined ? {} : { legacyKeys }),
			...(format === undefined ? {} : { format }),
			...(row.group === undefined ? {} : { group: row.group }),
			...(row.rationale === undefined ? {} : { rationale: row.rationale }),
			...(row.service === undefined ? {} : {
				service: Object.freeze({
					field: row.service.field,
					...(row.service.scale === undefined ? {} : { scale: row.service.scale }),
				}),
			}),
		}) as SettingSpec;
	}
}
