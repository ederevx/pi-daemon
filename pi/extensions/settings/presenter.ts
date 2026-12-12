/** pi-daemon's composition of the shared settings kit. */

import { DAEMON_GROUPS, DAEMON_SETTINGS, PI_DAEMON_NAMESPACE } from "./declarations.ts";
import { SettingsPresenter } from "./kit/presenter.ts";
import { SettingsStore } from "./store.ts";
import type { SettingSpec } from "./kit/types.ts";

export type {
	ApplyResult,
	Notify,
	SettingKind,
	SettingRow,
	SettingSpec,
	SettingsChange,
	SubmenuDone,
	ViewTheme,
} from "./kit/types.ts";

/** Settings owned by the daemon: they take effect on its next restart. */
export class DaemonSettingsPresenter extends SettingsPresenter {
	constructor(
		store: SettingsStore = new SettingsStore(),
		declarations: readonly SettingSpec[] = DAEMON_SETTINGS,
	) {
		super({ namespace: PI_DAEMON_NAMESPACE, settings: declarations,
			groups: DAEMON_GROUPS }, store);
	}
}
