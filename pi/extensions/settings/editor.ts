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

	/** Persist one accepted row value, or report why it was rejected. */
	apply(
		id: string,
		value: string,
		readSpecs: () => SettingSpec[],
	): ApplyResult {
		const spec = readSpecs().find((candidate) => candidate.id === id);
		if (!spec) return { error: `unknown pi-daemon setting: ${id}` };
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
		return new ExtensionInputComponent(spec.label, spec.description, submit,
			() => done(undefined), { initialValue: currentValue });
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
