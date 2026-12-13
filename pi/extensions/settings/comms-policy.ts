/**
 * pi-daemon — effective agent-comms policy.
 *
 * One responsibility: answer the presentation and reception tuning the
 * comms surface runs with, resolving the `piDaemon.comms` section through
 * the shared resolver on every read and never caching it. The floors and the
 * legacy millisecond spellings live in the declaration, not here.
 */

import {
	DAEMON_SETTINGS,
	declaration,
	secondsFromLegacy,
} from "./declarations.ts";
import { SettingResolver } from "./kit/resolver.ts";
import { SettingsStore } from "./store.ts";

/** The comms surface's effective settings, in whole seconds. */
export interface CommsSettings {
	enabled: boolean;
	previewChars: number;
	waitUpdateSeconds: number;
	waitLiveLines: number;
	waitHistoryLines: number;
	activityArguments: boolean;
	holdSeconds: number;
	retryInitialSeconds: number;
	retryMaxSeconds: number;
}

/** The keys the comms section itself owns. */
export type CommsKey =
	"enabled" | "previewChars" | "waitUpdateSeconds" | "waitLiveLines"
	| "waitHistoryLines" | "activityArguments" | "holdSeconds"
	| "retryInitialSeconds" | "retryMaxSeconds";

const COMMS_IDS = DAEMON_SETTINGS
	.filter((spec) => spec.id.startsWith("comms."))
	.map((spec) => spec.id);

const RESOLVER = new SettingResolver(DAEMON_SETTINGS);

/** The floor each tunable stands on, read from its declaration. */
export const COMMS_FLOORS = Object.freeze(
	Object.fromEntries(COMMS_IDS
		.filter((id) => declaration(id).floor !== undefined)
		.map((id) => [id.slice("comms.".length), declaration(id).floor])),
) as Record<Exclude<CommsKey, "enabled" | "activityArguments" | "holdSeconds">,
	number>;

/** The stored millisecond spellings each duration replaced. */
export const COMMS_LEGACY = Object.freeze(
	Object.fromEntries(COMMS_IDS
		.filter((id) => declaration(id).legacyKeys !== undefined)
		.map((id) => [id.slice("comms.".length),
			declaration(id).legacyKeys![0].key])),
) as Record<string, string>;

export class CommsPolicy {
	static readonly DEFAULTS = Object.freeze(
		Object.fromEntries(COMMS_IDS.map((id) =>
			[id.slice("comms.".length), declaration(id).defaultValue])),
	) as Record<CommsKey, boolean | number>;

	static readonly LEGACY = COMMS_LEGACY;

	static secondsFromLegacy(raw: unknown): number | undefined {
		return secondsFromLegacy(raw) ?? undefined;
	}

	constructor(
		private readonly store: Pick<SettingsStore, "section"> =
			new SettingsStore(),
	) {}

	/** One comms setting through the shared resolver. */
	resolve(key: CommsKey): {
		value: unknown;
		pinned: boolean;
		pinnedBy?: string;
	} {
		return RESOLVER.resolve(`comms.${key}`, () => this.store.section());
	}

	/** The effective settings; the resolver already applied the floors. */
	settings(): CommsSettings {
		const value = (key: CommsKey): unknown => this.resolve(key).value;
		return {
			enabled: value("enabled") as boolean,
			previewChars: value("previewChars") as number,
			waitUpdateSeconds: value("waitUpdateSeconds") as number,
			waitLiveLines: value("waitLiveLines") as number,
			waitHistoryLines: value("waitHistoryLines") as number,
			activityArguments: value("activityArguments") as boolean,
			holdSeconds: value("holdSeconds") as number,
			retryInitialSeconds: value("retryInitialSeconds") as number,
			retryMaxSeconds: value("retryMaxSeconds") as number,
		};
	}
}
