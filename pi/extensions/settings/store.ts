/** pi-daemon's settings store, bound to the declared namespace and rows. */

import { DAEMON_SETTINGS, PI_DAEMON_NAMESPACE } from "./declarations.ts";
import { SettingsStore as KitStore } from "./kit/store.ts";
import type { SettingSpec } from "./kit/types.ts";

/** The top-level settings namespace this store owns. */
export const DAEMON_NAMESPACE = PI_DAEMON_NAMESPACE.key;

export class SettingsStore extends KitStore {
	constructor(
		namespace: string = DAEMON_NAMESPACE,
		specs: readonly SettingSpec[] = DAEMON_SETTINGS,
	) {
		super(namespace, specs);
	}
}
