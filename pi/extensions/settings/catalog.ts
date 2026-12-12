/**
 * pi-daemon — the settings catalogue.
 *
 * One responsibility: list every piDaemon setting in dock order with the
 * data that identifies and resolves it. Rows are flat: the standard forbids
 * heading rows, so related options share a label prefix instead of a parent
 * row. It owns no rendering and no persistence.
 */

import { CommsPolicy, type CommsKey } from "./comms-policy.ts";
import { DaemonPolicy, type DaemonKey } from "./daemon-policy.ts";
import { DelegationPolicy } from "./delegation-policy.ts";
import { OffloadPolicy } from "./offload-policy.ts";
import { RemotePolicy } from "./remote-policy.ts";
import { SettingCodec } from "./codec.ts";
import type { SettingSpec } from "./types.ts";

/** One setting and the resolution that produces its effective value. */
export interface SettingEntry {
	spec: SettingSpec;
	resolve(readStored: () => unknown): {
		value: unknown;
		pinned: boolean;
		pinnedBy?: string;
	};
}

export class SettingsCatalog {
	/** The specs alone, in dock order. */
	specs(): SettingSpec[] {
		return this.entries().map((entry) => entry.spec);
	}

	/** Every row bound to its resolver. */
	private entries(): SettingEntry[] {
		return [
			this.daemon("sessionReapIdleHours", "Session reap idle (hours)",
				"Ask detached model-idle hosted sessions to exit after this " +
				"many hours; 0 disables"),
			this.daemon("gcIdleHours", "Store retention (hours)",
				"Age limit for stopped records and unheld conversations; " +
				"0 disables"),
			this.daemon("reloadSignalGraceSeconds",
				"Reload signal grace (seconds)",
				"Wait for an in-session reload signal before typing /reload"),
			{
				spec: {
					id: "offload.enabled", label: "Offload enabled",
					description: "Enable bash offloading",
					key: "offload.enabled", kind: "flag",
					defaultValue: OffloadPolicy.DEFAULTS.enabled,
					env: OffloadPolicy.ENV.enabled, envMode: "off-word",
				},
				resolve: (readStored) => this.offload.resolve(readStored),
			},
			{
				spec: {
					id: "remoteGuard.enabled", label: "Remote work guard",
					description: "Refuse remote shells and remote work; file " +
						"transfers remain allowed",
					key: "remoteGuard.enabled", kind: "flag",
					defaultValue: RemotePolicy.DEFAULTS.enabled,
					env: RemotePolicy.ENV.enabled, envMode: "off-word",
				},
				resolve: () => this.remote.resolve(),
			},
			this.daemon("transcriptIndex", "Conversation index",
				"Keep a .jsonl.idx sidecar so a reader avoids a full parse"),
			this.daemon("transcriptIndexIntervalSeconds",
				"Index interval (seconds)", "Index poll cadence"),
			this.daemon("transcriptIndexMaxMb", "Index cap (MiB)",
				"Skip or rebuild an index larger than this"),
			this.daemon("transcriptIndexMaxLineMb", "Index line cap (MiB)",
				"Longest conversation line to cover"),
			this.daemon("transcriptGcAutomatic",
				"Automatic conversation cleanup",
				"Run the transcript cleanup pass on the daemon's schedule"),
			this.daemon("transcriptGcExclusive",
				"Allow unattended deletion",
				"Permit cleanup to delete conversations with no owner " +
				"present; it neither schedules cleanup nor makes a " +
				"conversation eligible on its own"),
			{
				spec: {
					id: "comms.enabled", label: "Communications enabled",
					description: "Off disables the receiver, delivery and the " +
						"acknowledgement gate",
					key: "comms.enabled", kind: "flag",
					defaultValue: CommsPolicy.DEFAULTS.enabled,
				},
				resolve: () => this.comms.resolve("enabled"),
			},
			this.commsNumber("previewChars", "Preview length (characters)",
				"The collapsed one-line preview's length; at least " +
				"12 characters"),
			this.commsNumber("waitUpdateSeconds",
				"Wait update interval (seconds)",
				"How often a foreground wait refreshes its tool window"),
			this.commsNumber("holdSeconds", "Receive hold (seconds)",
				"How long a receive call holds before returning; 0 returns " +
				"at once"),
			this.commsNumber("retryInitialSeconds",
				"Initial retry delay (seconds)",
				"The receiver's first delay after a failing hold"),
			this.commsNumber("retryMaxSeconds",
				"Maximum retry delay (seconds)",
				"The receiver's retry ceiling; never below the initial " +
				"delay"),
			{
				spec: {
					id: "delegation.enabled", label: "Delegation gate",
					description: "Require a delegation assessment before " +
						"implementation tools",
					key: "delegation.enabled", kind: "flag",
					defaultValue: DelegationPolicy.DEFAULTS.enabled,
					env: DelegationPolicy.ENV.enabled,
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
					integer: true,
					defaultValue: DelegationPolicy.BAND_PERCENT,
					env: DelegationPolicy.ENV.bandPercent,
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
					integer: true,
					defaultValue: DelegationPolicy.LARGE_PERCENT,
					env: DelegationPolicy.ENV.largePercent,
					max: DelegationPolicy.MAX_PERCENT,
				},
				resolve: (readStored) =>
					this.delegation.resolveLarge(readStored),
			},
		];
	}

	/** Resolve one spec: its environment, then a legacy environment, then
	 *  the stored value, then the default. A valid environment pins the row. */
	static resolveSpec(
		spec: SettingSpec,
		readStored: () => unknown,
	): { value: unknown; pinned: boolean; pinnedBy?: string } {
		const decode = (raw: unknown): unknown => {
			const parsed = spec.envMode === "off-word" && spec.kind === "flag"
				? (typeof raw === "boolean" ? raw : String(raw) !== "off")
				: SettingCodec.parse(spec.kind, raw);
			return parsed !== null
				&& SettingCodec.withinUpperBound(parsed, spec.max)
				? parsed : null;
		};
		for (const name of [spec.env, spec.legacyEnv]) {
			const raw = SettingsCatalog.envValue(name);
			if (raw === undefined) continue;
			const value = decode(raw);
			if (value !== null) return { value, pinned: true, pinnedBy: name };
		}
		const stored = readStored();
		const value = stored === undefined || stored === ""
			? null : decode(stored);
		return value === null
			? { value: spec.defaultValue, pinned: false }
			: { value, pinned: false };
	}

	private static envValue(env?: string): string | undefined {
		if (env === undefined) return undefined;
		const raw = process.env[env];
		return raw === undefined || raw === "" ? undefined : raw;
	}

	private readonly offload: OffloadPolicy;
	private readonly comms: CommsPolicy;
	private readonly remote: RemotePolicy;
	private readonly delegation: DelegationPolicy;

	constructor(store: { section(): Record<string, unknown> } = undefined as never) {
		this.offload = new OffloadPolicy(store as never);
		this.comms = new CommsPolicy(store as never);
		this.remote = new RemotePolicy(store as never);
		this.delegation = new DelegationPolicy(store as never);
	}

	/** One daemon row from its policy-owned definition. */
	private daemon(key: DaemonKey, label: string, description: string): SettingEntry {
		const defaultValue = DaemonPolicy.DEFAULTS[key];
		const max = (DaemonPolicy.BOUNDS as Record<string, number>)[key];
		return {
			spec: {
				id: key,
				label,
				description,
				key,
				kind: typeof defaultValue === "boolean" ? "flag" : "number",
				...(typeof defaultValue === "boolean" ? {} : { integer: true }),
				defaultValue,
				env: DaemonPolicy.ENV[key],
				...(max === undefined ? {} : { max }),
			},
			resolve: (readStored) => DaemonPolicy.resolve(key, readStored),
		};
	}

	/** One whole-second or whole-count comms row. */
	private commsNumber(
		key: keyof typeof CommsPolicy.DEFAULTS,
		label: string,
		description: string,
	): SettingEntry {
		return {
			spec: {
				id: `comms.${key}`, label, description,
				key: `comms.${key}`, kind: "number", integer: true,
				defaultValue: CommsPolicy.DEFAULTS[key as CommsKey],
			},
			resolve: () => this.comms.resolve(key as CommsKey),
		};
	}
}
