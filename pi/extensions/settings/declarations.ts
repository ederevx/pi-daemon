/**
 * pi-daemon — the one declaration of every piDaemon setting.
 *
 * `declarations.json` is the source both the dock and the Python service
 * read; the shared kit validates it once and hands out frozen specs.
 */

import { DeclarationFile } from "./kit/declaration-file.ts";

const FILE = DeclarationFile.load(
	new URL("./declarations.json", import.meta.url));

export const PI_DAEMON_NAMESPACE = FILE.namespace;

export const DAEMON_SETTINGS = FILE.settings;

export const DAEMON_GROUPS = FILE.groups;

/** The legacy millisecond converter, re-exported for the policies. */
export function secondsFromLegacy(raw: unknown): number | null {
	return DeclarationFile.secondsFromLegacy(raw);
}

/** A declaration by id, for the policies that derive their maps from it. */
export function declaration(id: string): import("./kit/types.ts").SettingSpec {
	const spec = DAEMON_SETTINGS.find((candidate) => candidate.id === id);
	if (spec === undefined) throw new Error(`unknown pi-daemon setting: ${id}`);
	return spec;
}
