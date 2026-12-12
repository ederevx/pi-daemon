/**
 * pi-daemon — the daemon settings rows' own defaults and bounds.
 *
 * One responsibility: own the seven service knobs the settings dock
 * exposes, and resolve each one from its environment, stored value, or
 * frozen default.
 */

import { SettingCodec } from "./codec.ts";
import { SettingSource, type ResolvedSetting } from "./setting-source.ts";

export class DaemonPolicy {
	/** No artifact this daemon owns may outlive a week. */
	static readonly STORE_RETENTION_MAX_HOURS = 168;

	static readonly DEFAULTS = Object.freeze({
		sessionReapIdleHours: 1,
		gcIdleHours: DaemonPolicy.STORE_RETENTION_MAX_HOURS,
		reloadSignalGraceSeconds: 2,
		transcriptIndex: true,
		transcriptIndexIntervalSeconds: 3,
		transcriptIndexMaxMb: 4,
		transcriptIndexMaxLineMb: 16,
		transcriptGcAutomatic: false,
		transcriptGcExclusive: false,
	} as const);

	static readonly ENV = Object.freeze({
		sessionReapIdleHours: "PI_DAEMON_SESSION_REAP_IDLE_HOURS",
		gcIdleHours: "PI_DAEMON_GC_IDLE_HOURS",
		reloadSignalGraceSeconds: "PI_PTYD_RELOAD_SIGNAL_GRACE",
		transcriptIndex: "PI_PTYD_TRANSCRIPT_INDEX",
		transcriptIndexIntervalSeconds: "PI_PTYD_TRANSCRIPT_INDEX_INTERVAL",
		transcriptIndexMaxMb: "PI_PTYD_TRANSCRIPT_INDEX_MAX_MB",
		transcriptIndexMaxLineMb: "PI_PTYD_TRANSCRIPT_INDEX_MAX_LINE_MB",
		transcriptGcAutomatic: "PI_DAEMON_TRANSCRIPT_GC_AUTOMATIC",
		transcriptGcExclusive: "PI_DAEMON_TRANSCRIPT_GC_EXCLUSIVE",
	} as const);

	static readonly BOUNDS = Object.freeze({
		gcIdleHours: DaemonPolicy.STORE_RETENTION_MAX_HOURS,
	} as const);

	/** Resolve one row through the environment, stored value, or default. */
	static resolve(
		key: DaemonKey,
		readStored: () => unknown,
	): ResolvedSetting<unknown> {
		const fallback = DaemonPolicy.DEFAULTS[key];
		const kind = typeof fallback === "boolean" ? "flag" : "number";
		const max = (DaemonPolicy.BOUNDS as Record<string, number>)[key];
		const decode = (raw: unknown): unknown => {
			const parsed = SettingCodec.parse(kind, raw);
			if (parsed === null) return null;
			return SettingCodec.withinUpperBound(parsed, max) ? parsed : null;
		};
		return SettingSource.resolve(
			DaemonPolicy.ENV[key],
			readStored,
			fallback,
			decode,
			decode,
		);
	}
}

export type DaemonKey = keyof typeof DaemonPolicy.DEFAULTS;
