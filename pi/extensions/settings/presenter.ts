/**
 * pi-daemon — settings dock presenter.
 *
 * The composition `/daemon-settings` installs: one store, one catalogue,
 * one editor and one dock. Every default and decision is owned by a policy;
 * the public surface remains the one existing callers import.
 */

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";

import {
	SettingsCatalog,
	type SettingEntry,
} from "./catalog.ts";
import { SettingCodec } from "./codec.ts";
import { SettingsDock } from "./dock.ts";
import { SettingsEditor } from "./editor.ts";
import { SettingsStore } from "./store.ts";
import type {
	ApplyResult,
	Notify,
	SettingKind,
	SettingRow,
	SettingSpec,
	SettingsChange,
} from "./types.ts";

export type {
	ApplyResult,
	Notify,
	SettingKind,
	SettingRow,
	SettingSpec,
	SettingsChange,
	SubmenuDone,
	ViewTheme,
} from "./types.ts";

/** Settings owned by the daemon: they take effect on its next restart. */
export class DaemonSettingsPresenter {
	private readonly store: SettingsStore;
	private readonly catalog: SettingsCatalog;
	private readonly editor: SettingsEditor;
	private readonly dock: SettingsDock;

	constructor(store: SettingsStore = new SettingsStore()) {
		this.store = store;
		this.catalog = new SettingsCatalog(store);
		this.editor = new SettingsEditor(store, SettingsDock.stderrNotify);
		this.dock = new SettingsDock(store, this.catalog, this.editor);
	}

	/** Every piDaemon setting, in dock order. */
	specs(): SettingSpec[] {
		return this.catalog.specs();
	}

	/** The rows: every setting, then the trailing restore action. */
	rows(notify?: Notify): SettingRow[] {
		return this.dock.rows(
			notify,
			() => this.entries(),
			(target) => this.restoreDefaults(target),
		);
	}

	/** Delete the stored `piDaemon` overrides, reporting the outcome. */
	restoreDefaults(notify?: Notify): void {
		this.editor.restoreDefaults(notify);
	}

	/** Persist one accepted row value, or report why it was rejected. */
	apply(id: string, value: string): ApplyResult {
		return this.editor.apply(id, value, () => this.specs());
	}

	/** Present the rows in pi's settings view when a TUI is available,
	 *  otherwise list them on stderr. */
	async present(
		ui: ExtensionUIContext | undefined,
		mode: string | undefined,
		onChange: SettingsChange,
	): Promise<void> {
		await this.dock.present(ui, mode, onChange,
			(notify) => this.rows(notify));
	}

	static parse(kind: SettingKind, raw: unknown): unknown {
		return SettingCodec.parse(kind, raw);
	}

	static display(kind: SettingKind, value: unknown): string {
		return SettingCodec.display(kind, value);
	}

	static hint(kind: SettingKind): string {
		return SettingCodec.hint(kind);
	}

	static formatRow(row: SettingRow): string {
		return SettingCodec.formatRow(row);
	}

	/** Read a dotted key out of a nested object. */
	static lookup(
		section: Record<string, unknown>,
		key: string,
	): unknown {
		return SettingsStore.lookup(section, key);
	}

	/** The stock policy-bound entries, or an adapter for overridden specs. */
	private entries(): SettingEntry[] {
		const specs = this.specs();
		return SettingsCatalog.sameSpecs(specs, this.catalog.specs())
			? this.catalog.entries()
			: this.catalog.entriesFor(specs);
	}
}
