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
import type { SettingEntry } from "./types.ts";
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
		/** The effective floor another row sets, when this row has one. */
		private readonly floorFor: (spec: SettingSpec) => number | undefined =
			() => undefined,
		private readonly product: string = "pi-daemon",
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
		if (!entry) return { error: `unknown ${this.product} setting: ${id}` };
		const { spec } = entry;
		if (entry.resolve().pinned) {
			return { error: `${spec.label} is set by the environment and is ` +
				`read-only` };
		}
		const checked = this.check(spec, value);
		if ("error" in checked) return checked;
		try {
			this.store.set(spec.id, checked.value);
		} catch (err) {
			return { error: err instanceof Error ? err.message : String(err) };
		}
		return { label: spec.label };
	}

	/** One validation path for a submission and a direct apply. */
	private check(
		spec: SettingSpec,
		raw: unknown,
	): { value: unknown } | { error: string } {
		const checked = SettingCodec.validate(spec, raw);
		if ("error" in checked) return checked;
		const floor = this.floorFor(spec);
		if (floor !== undefined && typeof checked.value === "number"
			&& checked.value < floor) {
			return { error: `${spec.label}: enter a value of at least ` +
				`${floor}` };
		}
		return checked;
	}

	/** Delete the stored `piDaemon` overrides, reporting the outcome. */
	restoreDefaults(notify: Notify = this.notify): void {
		try {
			this.store.reset();
			notify(`Restored ${this.product} default configuration; options pinned ` +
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
			const checked = this.check(spec, raw);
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
