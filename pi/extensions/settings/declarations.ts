/**
 * pi-daemon — the one declaration of every piDaemon setting.
 *
 * Reading, display, editing and reset all start here: a policy derives its
 * defaults, environment names and bounds from this list, and the dock and
 * the editor resolve rows through the same resolver over it. Rows are flat
 * in a fixed order; the standard forbids heading rows.
 */

import type { SettingSpec } from "./types.ts";

const STORE_RETENTION_MAX_HOURS = 168;

export const PI_DAEMON_NAMESPACE = { key: "piDaemon", product: "pi-daemon" };

/** Stored milliseconds become whole seconds, never shortening a delay. */
export function secondsFromLegacy(raw: unknown): number | null {
	const value = typeof raw === "number" ? raw : Number(raw);
	if (!Number.isFinite(value) || value < 0) return null;
	if (value === 0) return 0;
	const seconds = Math.ceil(value / 1000);
	return Number.isSafeInteger(seconds) ? seconds : null;
}

const daemon = (
	id: string,
	label: string,
	description: string,
	kind: "flag" | "number",
	defaultValue: boolean | number,
	env: string | undefined,
	extra: Partial<SettingSpec> = {},
): SettingSpec => ({
	id,
	label,
	description,
	key: id,
	kind,
	defaultValue,
	...(env === undefined ? {} : { env }),
	...(kind === "number" ? { integer: true } : {}),
	...extra,
});

export const DAEMON_SETTINGS: readonly SettingSpec[] = Object.freeze([
	daemon("sessionReapIdleHours", "Session reap idle (hours)",
		"Ask detached model-idle hosted sessions to exit after this many " +
		"hours; 0 disables", "number", 1,
		"PI_DAEMON_SESSION_REAP_IDLE_HOURS"),
	daemon("gcIdleHours", "Store retention (hours)",
		"Age limit for stopped records and unheld conversations; 0 disables",
		"number", STORE_RETENTION_MAX_HOURS, "PI_DAEMON_GC_IDLE_HOURS",
		{ max: STORE_RETENTION_MAX_HOURS }),
	daemon("reloadSignalGraceSeconds", "Reload signal grace (seconds)",
		"Wait for an in-session reload signal before typing /reload",
		"number", 2, "PI_PTYD_RELOAD_SIGNAL_GRACE", { min: 1 }),
	{
		id: "offload.enabled", label: "Offload enabled",
		description: "Enable bash offloading", key: "offload.enabled",
		kind: "flag", defaultValue: true, env: "PI_OFFLOAD",
		envMode: "off-word",
	},
	{
		id: "remoteGuard.enabled", label: "Remote work guard",
		description: "Refuse remote shells and remote work; file transfers " +
			"remain allowed", key: "remoteGuard.enabled", kind: "flag",
		defaultValue: true, env: "PI_REMOTE_GUARD", envMode: "off-word",
	},
	daemon("transcriptIndex", "Conversation index",
		"Keep a .jsonl.idx sidecar so a reader avoids a full parse",
		"flag", true, "PI_PTYD_TRANSCRIPT_INDEX"),
	daemon("transcriptIndexIntervalSeconds", "Index interval (seconds)",
		"Index poll cadence", "number", 3,
		"PI_PTYD_TRANSCRIPT_INDEX_INTERVAL"),
	daemon("transcriptIndexMaxMb", "Index cap (MiB)",
		"Skip or rebuild an index larger than this", "number", 4,
		"PI_PTYD_TRANSCRIPT_INDEX_MAX_MB"),
	daemon("transcriptIndexMaxLineMb", "Index line cap (MiB)",
		"Longest conversation line to cover", "number", 16,
		"PI_PTYD_TRANSCRIPT_INDEX_MAX_LINE_MB"),
	daemon("transcriptGcAutomatic", "Automatic conversation cleanup",
		"Run the transcript cleanup pass on the daemon's schedule",
		"flag", false, "PI_DAEMON_TRANSCRIPT_GC_AUTOMATIC"),
	daemon("transcriptGcExclusive", "Allow unattended deletion",
		"Permit cleanup to delete conversations with no owner present; it " +
		"neither schedules cleanup nor makes a conversation eligible on " +
		"its own", "flag", false, "PI_DAEMON_TRANSCRIPT_GC_EXCLUSIVE"),
	{
		id: "comms.enabled", label: "Communications enabled",
		description: "Off disables the receiver, delivery and the " +
			"acknowledgement gate", key: "comms.enabled", kind: "flag",
		defaultValue: true,
	},
	daemon("comms.previewChars", "Preview length (characters)",
		"The collapsed one-line preview's length; at least 12 characters",
		"number", 96, undefined, { floor: 12 }),
	daemon("comms.waitUpdateSeconds", "Wait update interval (seconds)",
		"How often a foreground wait refreshes its tool window",
		"number", 1, undefined, {
			floor: 1,
			legacyKeys: [{ key: "comms.waitUpdateMs", convert: secondsFromLegacy }],
		}),
	daemon("comms.holdSeconds", "Receive hold (seconds)",
		"How long a receive call holds before returning; 0 returns at once",
		"number", 60, undefined, {
			legacyKeys: [{ key: "comms.holdMs", convert: secondsFromLegacy }],
		}),
	daemon("comms.retryInitialSeconds", "Initial retry delay (seconds)",
		"The receiver's first delay after a failing hold", "number", 1, undefined,
		{
			floor: 1,
			legacyKeys: [{
				key: "comms.retryInitialMs", convert: secondsFromLegacy,
			}],
		}),
	daemon("comms.retryMaxSeconds", "Maximum retry delay (seconds)",
		"The receiver's retry ceiling; never below the initial delay",
		"number", 30, undefined, {
			floor: 1,
			floorOf: "comms.retryInitialSeconds",
			legacyKeys: [{ key: "comms.retryMaxMs", convert: secondsFromLegacy }],
		}),
	{
		id: "delegation.enabled", label: "Delegation gate",
		description: "Require a delegation assessment before implementation " +
			"tools", key: "delegation.enabled", kind: "flag",
		defaultValue: true, env: "PI_DELEGATION_GATE", envMode: "off-word",
	},
	daemon("delegation.bandPercent", "Delegation band (%)",
		"Ask again after the work grows by this share of the model's " +
		"window; 0 asks once", "number", 10,
		"PI_DELEGATION_BAND_PERCENT", { max: 100 }),
	daemon("delegation.largePercent", "Delegation size (%)",
		"New ordinary splits require this share of the model's context " +
		"window. An independent audit can split at any size. 0 counts " +
		"every measured task as large", "number", 25,
		"PI_DELEGATION_LARGE_PERCENT", { max: 100 }),
]);

/** A declaration by id, for the policies that derive their maps from it. */
export function declaration(id: string): SettingSpec {
	const spec = DAEMON_SETTINGS.find((candidate) => candidate.id === id);
	if (spec === undefined) throw new Error(`unknown pi-daemon setting: ${id}`);
	return spec;
}
