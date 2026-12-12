/**
 * pi-daemon — the settings dock.
 *
 * One responsibility: turn catalogue entries into rows and present them in
 * pi's settings view or the non-TUI listing. It owns no policy decision and
 * no persistence.
 */

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";

import type { SettingsCatalog, SettingEntry } from "./catalog.ts";
import { SettingCodec } from "./codec.ts";
import type { SettingsEditor } from "./editor.ts";
import { SettingsStore } from "./store.ts";
import type {
	Notify,
	SettingRow,
	SettingsChange,
} from "./types.ts";
import { DaemonSettingsView } from "./view.ts";

export class SettingsDock {
	static readonly stderrNotify: Notify = (message) => {
		console.error(`pi-daemon-settings: ${message}`);
	};

	constructor(
		private readonly store: SettingsStore,
		private readonly catalog: SettingsCatalog,
		private readonly editor: SettingsEditor,
	) {}

	/** Every leaf row in dock order, then the trailing restore action.
	 *  Grouping for the TUI happens in the view, from the same rows. */
	rows(
		notify: Notify = SettingsDock.stderrNotify,
		buildEntries: () => SettingEntry[] = () => this.catalog.entries(),
		restore: (notify: Notify) => void =
			(target) => this.editor.restoreDefaults(target),
	): SettingRow[] {
		const rows = buildEntries().map((entry) => this.row(entry, notify));
		rows.push(this.restoreRow(notify, restore));
		return rows;
	}

	/** Present the rows in pi's settings view when a TUI is available,
	 *  otherwise list them on stderr. A failed presentation reports why above
	 *  the listing, because a silent fallback reads as the command doing
	 *  nothing. */
	async present(
		ui: ExtensionUIContext | undefined,
		mode: string | undefined,
		onChange: SettingsChange,
		build: (notify: Notify) => SettingRow[] = (notify) => this.rows(notify),
	): Promise<void> {
		const notify: Notify = ui?.notify
			? (message, kind) => ui.notify(message, kind)
			: SettingsDock.stderrNotify;
		const rows = build(notify);
		if (mode === "tui" && typeof ui?.custom === "function") {
			try {
				await ui.custom((_tui, theme, _keybindings, done) =>
					new DaemonSettingsView(rows, theme, onChange,
						() => done(undefined), notify));
				return;
			} catch (err) {
				const reason = err instanceof Error ? err.message : String(err);
				notify(`pi-daemon: settings presentation failed: ${reason}` +
					`\n\n${this.listing(rows)}`, "error");
				return;
			}
		}
		this.printRows(rows);
	}

	/** One row: flags expose cycle values, everything else an editor. */
	private row(entry: SettingEntry, notify: Notify): SettingRow {
		const { spec } = entry;
		const resolved = entry.resolve(
			() => SettingsStore.lookup(this.store.section(), spec.key));
		const pinnedBy = resolved.pinnedBy ?? spec.env;
		const description = resolved.pinned && pinnedBy !== undefined
			? `${spec.description}. Read-only, set by ${pinnedBy}.`
			: spec.description;
		const base = {
			id: spec.id,
			label: spec.label,
			description,
			value: SettingCodec.display(spec.kind, resolved.value),
		};
		// A pinned value is shown but not editable: no cycle values and no
		// editor, so the environment stays the only writer.
		if (resolved.pinned) return base;
		if (spec.kind === "flag") {
			return { ...base, values: ["true", "false"] };
		}
		return {
			...base,
			submenu: (currentValue, done) =>
				this.editor.input(spec, currentValue, done, notify),
		};
	}

	/** The trailing action row: a confirmation submenu that deletes the
	 *  stored `piDaemon` overrides. */
	private restoreRow(
		notify: Notify,
		restore: (notify: Notify) => void,
	): SettingRow {
		return {
			id: "restoreDefaults",
			label: "Restore default configuration",
			description: "Delete the stored piDaemon overrides and return " +
				"every option to its built-in default. Options pinned by an " +
				"environment variable still win.",
			value: "",
			submenu: (_currentValue, done) =>
				this.editor.confirmRestore(done, restore, notify),
		};
	}

	/** Print the rows to stderr for non-UI modes. */
	private printRows(rows: SettingRow[]): void {
		console.error(this.listing(rows));
	}

	/** The rows as a plain listing, shared by stderr and the failure notice. */
	private listing(rows: SettingRow[]): string {
		return "pi-daemon-settings:\n  "
			+ rows.map((row) => SettingCodec.formatRow(row))
				.join("\n  ");
	}
}
