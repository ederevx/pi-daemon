/**
 * pi-daemon — the settings dock catalogue.
 *
 * One responsibility: list every piDaemon setting in dock order and bind
 * each one to its owning policy's resolution. It owns no text rendering
 * and no persistence.
 */

import { DaemonPolicy, type DaemonKey } from "./daemon-policy.ts";
import { DelegationPolicy } from "./delegation-policy.ts";
import { FlagPolicy } from "./flag-policy.ts";
import { OffloadPolicy } from "./offload-policy.ts";
import { SettingCodec } from "./codec.ts";
import { SettingSource, type ResolvedSetting } from "./setting-source.ts";
import { SettingsStore } from "./store.ts";
import type { SettingSpec } from "./types.ts";

/** One setting and the policy decision that resolves it. */
export interface SettingEntry {
	spec: SettingSpec;
	resolve(readStored: () => unknown): ResolvedSetting<unknown>;
}

export class SettingsCatalog {
	private readonly offload: OffloadPolicy;
	private readonly delegation: DelegationPolicy;

	constructor(store: Pick<SettingsStore, "section"> = new SettingsStore()) {
		this.offload = new OffloadPolicy(store);
		this.delegation = new DelegationPolicy(store);
	}

	/** Every entry in dock order. */
	entries(): SettingEntry[] {
		return [
			this.daemon("sessionReapIdleHours", "Session reap idle (h)",
				"Ask detached model-idle hosted sessions to exit after this " +
				"many hours; 0 disables"),
			this.daemon("gcIdleHours", "Store retention (h)",
				"Age limit for stopped records and unheld conversations; " +
				"0 disables"),
			this.daemon("reloadSignalGraceSeconds", "Reload signal grace",
				"Wait for an in-session reload signal before typing /reload"),
			this.daemon("transcriptIndex", "Conversation index",
				"Keep a .jsonl.idx sidecar so a reader avoids a full parse"),
			this.daemon("transcriptIndexIntervalSeconds",
				"Conversation index interval", "Index poll cadence"),
			this.daemon("transcriptIndexMaxMb",
				"Conversation index cap (MB)",
				"Skip/rebuild an index larger than this"),
			this.daemon("transcriptIndexMaxLineMb",
				"Conversation index max line (MB)",
				"Longest conversation line to cover"),
			{
				spec: {
					id: "offload.enabled", label: "Offload enabled",
					description: "Enable bash offloading",
					key: "offload.enabled", kind: "flag",
					defaultValue: OffloadPolicy.DEFAULTS.enabled,
					env: OffloadPolicy.ENV.enabled, envMode: "off-word",
				},
				resolve: (readStored) => this.offload.resolve(
					readStored, (raw) => SettingCodec.flag(raw)),
			},
			{
				spec: {
					id: "delegation.enabled", label: "Delegation gate",
					description: "Require a delegation assessment before " +
						"implementation tools",
					key: "delegation.enabled", kind: "flag",
					defaultValue: DelegationPolicy.DEFAULTS.enabled,
					env: DelegationPolicy.ENV.enabled, envMode: "off-word",
				},
				resolve: (readStored) => this.delegation.resolveEnabled(
					readStored, (raw) => SettingCodec.flag(raw)),
			},
			{
				spec: {
					id: "delegation.bandPercent", label: "Delegation band (%)",
					description: "Ask again after the work grows by this " +
						"share of the model's window; 0 asks once",
					key: "delegation.bandPercent", kind: "number",
					defaultValue: DelegationPolicy.BAND_PERCENT,
					env: DelegationPolicy.ENV.bandPercent,
					legacyEnv: undefined,
					max: DelegationPolicy.MAX_PERCENT,
				},
				resolve: (readStored) =>
					this.delegation.resolveBand(readStored),
			},
			{
				spec: {
					id: "delegation.largePercent",
					label: "Delegation size (%)",
					description: "New ordinary splits require this share of " +
						"the model's context window. An independent audit can " +
						"split at any size. 0 counts every measured task as " +
						"large",
					key: "delegation.largePercent", kind: "number",
					defaultValue: DelegationPolicy.LARGE_PERCENT,
					env: DelegationPolicy.ENV.largePercent,
					legacyEnv: undefined,
					max: DelegationPolicy.MAX_PERCENT,
				},
				resolve: (readStored) =>
					this.delegation.resolveLarge(readStored),
			},
		];
	}

	/** The specs alone, for callers that only list ids and labels. */
	specs(): SettingSpec[] {
		return this.entries().map((entry) => entry.spec);
	}

	/** Adapt arbitrary specs to the baseline source precedence, so a
	 *  presenter whose `specs()` is overridden still edits and renders the
	 *  overrides. */
	entriesFor(specs: readonly SettingSpec[]): SettingEntry[] {
		return specs.map((spec) => ({
			spec,
			resolve: (readStored) =>
				SettingsCatalog.resolveSpec(spec, readStored),
		}));
	}

	/** Whether two spec lists describe the same rows. */
	static sameSpecs(
		left: readonly SettingSpec[],
		right: readonly SettingSpec[],
	): boolean {
		return left.length === right.length
			&& left.every((spec, index) => {
				const other = right[index];
				return spec.id === other.id
					&& spec.label === other.label
					&& spec.description === other.description
					&& spec.key === other.key
					&& spec.kind === other.kind
					&& spec.defaultValue === other.defaultValue
					&& spec.env === other.env
					&& spec.legacyEnv === other.legacyEnv
					&& spec.max === other.max
					&& spec.envMode === other.envMode;
			});
	}

	/** The baseline primary-env, stored, legacy-env, default precedence for
	 *  a custom spec. */
	private static resolveSpec(
		spec: SettingSpec,
		readStored: () => unknown,
	): ResolvedSetting<unknown> {
		const decode = (raw: unknown): unknown => {
			const parsed = SettingCodec.parse(spec.kind, raw);
			return parsed !== null
				&& SettingCodec.withinUpperBound(parsed, spec.max)
				? parsed : null;
		};
		const envRaw = SettingsCatalog.envValue(spec.env);
		const legacyRaw = SettingsCatalog.envValue(spec.legacyEnv);
		const pinned = [envRaw, legacyRaw].some((raw) =>
			raw !== undefined
			&& (spec.envMode === "off-word" || decode(raw) !== null));
		const decodeEnv = spec.envMode === "off-word"
			? (raw: string) => FlagPolicy.decodeEnv(raw)
			: decode;
		const readLegacy = (): unknown => {
			const raw = SettingsCatalog.envValue(spec.legacyEnv);
			return raw === undefined ? null : decode(raw);
		};
		const resolved = SettingSource.resolveCandidates(
			envRaw, readStored, spec.defaultValue, decodeEnv, decode,
			readLegacy);
		return { value: resolved.value, pinned };
	}

	private static envValue(env?: string): string | undefined {
		if (env === undefined) return undefined;
		const raw = process.env[env];
		return raw === undefined || raw === "" ? undefined : raw;
	}

	/** One daemon row from its policy-owned definition. */
	private daemon(
		key: DaemonKey,
		label: string,
		description: string,
	): SettingEntry {
		const defaultValue = DaemonPolicy.DEFAULTS[key];
		const max = (DaemonPolicy.BOUNDS as Record<string, number>)[key];
		return {
			spec: {
				id: key,
				label,
				description,
				key,
				kind: typeof defaultValue === "boolean" ? "flag" : "number",
				defaultValue,
				env: DaemonPolicy.ENV[key],
				...(typeof defaultValue === "number"
					? { legacyEnv: undefined } : {}),
				...(max === undefined ? {} : { max }),
			},
			resolve: (readStored) => DaemonPolicy.resolve(key, readStored),
		};
	}
}
