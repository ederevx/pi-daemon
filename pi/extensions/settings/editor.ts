/**
 * pi-daemon — the settings editor.
 *
 * One responsibility: validate and persist one row change, and own the
 * input and restore submenus. It delegates every parse to the codec and
 * every row lookup to the caller's current spec list.
 */

import {
	ExtensionInputComponent,
	ExtensionSelectorComponent,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";

import { SettingCodec } from "./codec.ts";
import { SettingsStore } from "./store.ts";
import type { SettingEntry } from "./catalog.ts";
import type {
	ApplyResult,
	Notify,
	SettingSpec,
	SubmenuDone,
} from "./types.ts";

export class SettingsEditor {
	constructor(
		private readonly store: SettingsStore,
		private readonly notify: Notify,
	) {}

	/** Persist one accepted row value, or report why it was rejected. An
	 *  environment-pinned row refuses the write: re-resolving first keeps a
	 *  programmatic or CLI edit under the same rule as the dock. */
	apply(
		id: string,
		value: string,
		readEntries: () => SettingEntry[],
	): ApplyResult {
		const entry = readEntries().find((candidate) =>
			candidate.spec.id === id);
		if (!entry) return { error: `unknown pi-daemon setting: ${id}` };
		const { spec } = entry;
		if (entry.resolve(() =>
			SettingsStore.lookup(this.store.section(), spec.key)).pinned) {
			return { error: `${spec.label} is set by the environment and is ` +
				`read-only` };
		}
		const checked = SettingCodec.validate(spec, value);
		if ("error" in checked) return checked;
		try {
			this.store.set(spec.key, checked.value);
		} catch (err) {
			return { error: err instanceof Error ? err.message : String(err) };
		}
		return { label: spec.label };
	}

	/** Delete the stored `piDaemon` overrides, reporting the outcome. */
	restoreDefaults(notify: Notify = this.notify): void {
		try {
			this.store.reset();
			notify("Restored pi-daemon default configuration; options pinned " +
				"by an environment variable still win.", "info");
		} catch (err) {
			notify(err instanceof Error ? err.message : String(err), "error");
		}
	}

	/** The seeded text editor for one non-flag row. */
	input(
		spec: SettingSpec,
		currentValue: string,
		done: SubmenuDone,
		notify: Notify = this.notify,
	): Component {
		const submit = (raw: string): void => {
			const checked = SettingCodec.validate(spec, raw);
			if ("error" in checked) {
				notify(checked.error, "error");
				return;
			}
			done(SettingCodec.display(spec.kind, checked.value));
		};
		return new ExtensionInputComponent(spec.label, undefined, submit,
			() => done(undefined), {
				initialValue: currentValue,
				description: spec.description,
			});
	}

	/** The restore confirmation selector; either answer closes the row. */
	confirmRestore(
		done: SubmenuDone,
		restore: (notify: Notify) => void,
		notify: Notify = this.notify,
	): Component {
		return new ExtensionSelectorComponent(
			"Restore default configuration?",
			["Restore defaults", "Cancel"],
			(option) => {
				if (option === "Restore defaults") restore(notify);
				done();
			},
			() => done(),
		);
	}
}
