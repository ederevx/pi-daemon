/**
 * pi-daemon — effective agent-comms policy.
 *
 * One responsibility: answer the presentation and reception tuning the
 * comms surface runs with, resolving the `piDaemon.comms` settings
 * section on every read and never caching it — the tools, the receiver
 * and the acknowledgement ledger are separate modules and must not
 * disagree about a setting that changed after one of them read it.
 */

import { SettingCodec } from "./codec.ts";
import { SettingSource, type ResolvedSetting } from "./setting-source.ts";
import { SettingsStore } from "./store.ts";

/** The comms surface's effective settings, in whole seconds. */
export interface CommsSettings {
	/** Off disables the whole surface: receiver, delivery and gate. */
	enabled: boolean;
	/** The collapsed one-line preview length. */
	previewChars: number;
	/** The foreground wait's tool-window update cadence. */
	waitUpdateSeconds: number;
	/** The background hold the receiver asks for; the service caps it. */
	holdSeconds: number;
	/** The receiver's first retry delay after a failing hold. */
	retryInitialSeconds: number;
	/** The receiver's retry-delay ceiling. */
	retryMaxSeconds: number;
}

/** The keys the comms section itself owns. */
export type CommsKey = keyof typeof CommsPolicy.DEFAULTS;

/**
 * The floor each tunable stands on: a preview narrower than its own
 * ellipsis and header line cannot carry a collapsed payload, a wait
 * update faster than the clock can schedule only churns the window, a
 * receiver retry faster than the CLI's own failure cadence spins child
 * processes, and a retry ceiling below its initial step would never
 * bound anything.
 */
export const COMMS_FLOORS = Object.freeze({
	previewChars: 12,
	waitUpdateSeconds: 1,
	retryInitialSeconds: 1,
	retryMaxSeconds: 1,
} as const);

export class CommsPolicy {
	static readonly DEFAULTS = Object.freeze({
		enabled: true,
		previewChars: 96,
		waitUpdateSeconds: 1,
		holdSeconds: 60,
		retryInitialSeconds: 1,
		retryMaxSeconds: 30,
	} as const);

	/** The stored spellings each duration replaced, in milliseconds. */
	static readonly LEGACY = Object.freeze({
		waitUpdateSeconds: "waitUpdateMs",
		holdSeconds: "holdMs",
		retryInitialSeconds: "retryInitialMs",
		retryMaxSeconds: "retryMaxMs",
	} as const);

	/** Convert one legacy millisecond value to whole seconds, never
	 *  shortening a delay and never rounding a positive one to zero. */
	static secondsFromLegacy(raw: unknown): number | undefined {
		const value = SettingCodec.number(raw);
		if (value === null || value < 0) return undefined;
		if (value === 0) return 0;
		const seconds = Math.ceil(value / 1000);
		return Number.isSafeInteger(seconds) ? seconds : undefined;
	}

	constructor(
		private readonly store: Pick<SettingsStore, "section"> =
			new SettingsStore(),
	) {}

	/** Resolve one comms setting: stored seconds, then its legacy
	 *  millisecond spelling, then the declared default. */
	resolve(key: CommsKey): ResolvedSetting<unknown> {
		const section = this.store.section();
		const canonical = () =>
			SettingsStore.lookup(section, `comms.${key}`);
		const legacyKey =
			(CommsPolicy.LEGACY as Record<string, string>)[key];
		const legacy = (): unknown => {
			const raw = legacyKey === undefined
				? undefined
				: SettingsStore.lookup(section, `comms.${legacyKey}`);
			return key === "enabled" || key === "previewChars"
				? null
				: CommsPolicy.secondsFromLegacy(raw) ?? null;
		};
		return SettingSource.resolveCandidates(
			undefined,
			canonical,
			CommsPolicy.DEFAULTS[key],
			(raw) => CommsPolicy.decode(key, raw),
			(raw) => CommsPolicy.decode(key, raw),
			legacy,
		);
	}

	/** The effective settings, in whole seconds, with floors applied and
	 *  a retry ceiling never below its initial delay. */
	settings(): CommsSettings {
		const enabled = this.resolve("enabled").value as boolean;
		const previewChars = Math.max(
			this.resolve("previewChars").value as number,
			COMMS_FLOORS.previewChars);
		const waitUpdateSeconds = Math.max(
			this.resolve("waitUpdateSeconds").value as number,
			COMMS_FLOORS.waitUpdateSeconds);
		const retryInitialSeconds = Math.max(
			this.resolve("retryInitialSeconds").value as number,
			COMMS_FLOORS.retryInitialSeconds);
		const retryMaxSeconds = Math.max(
			this.resolve("retryMaxSeconds").value as number,
			COMMS_FLOORS.retryMaxSeconds,
			retryInitialSeconds);
		const holdSeconds = this.resolve("holdSeconds").value as number;
		return {
			enabled,
			previewChars,
			waitUpdateSeconds,
			holdSeconds,
			retryInitialSeconds,
			retryMaxSeconds,
		};
	}

	/** One stored value, decoded to the row's own type. */
	private static decode(key: CommsKey, raw: unknown): unknown {
		if (key === "enabled") return SettingCodec.flag(raw);
		const value = SettingCodec.number(raw);
		if (value === null) return null;
		return Number.isSafeInteger(value) ? value : null;
	}
}
