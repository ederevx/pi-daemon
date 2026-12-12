/**
 * The settings kit — the settings dock.
 *
 * One responsibility: turn resolved entries into rows and present them in
 * pi's settings view or the non-TUI listing. Grouped rows appear once under
 * a parent row whose submenu lists them. It owns no policy decision and no
 * persistence.
 */

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";

import { SettingCodec } from "./codec.ts";
import type { SettingsEditor } from "./editor.ts";
import type {
	Notify,
	SettingEntry,
	SettingGroup,
	SettingRow,
	SettingSpec,
	SettingsChange,
	SettingsNamespace,
	ViewTheme,
} from "./types.ts";
import { SettingsDockView } from "./view.ts";

const PLAIN_THEME: ViewTheme = { fg: (_color, text) => text };

export class SettingsDock {
	readonly stderrNotify: Notify;
	private theme: ViewTheme = PLAIN_THEME;
	private currentView: SettingsDockView | undefined;

	constructor(
		private readonly editor: SettingsEditor,
		private readonly namespace: SettingsNamespace,
		private readonly specs: readonly SettingSpec[],
		private readonly groups: readonly SettingGroup[],
	) {
		this.stderrNotify = (message) => {
			console.error(`${namespace.product}-settings: ${message}`);
		};
	}

	/** Every row in declaration order, with each group at its first
	 *  member's position, then the trailing restore action. */
	rows(
		buildEntries: () => SettingEntry[],
		notify: Notify = this.stderrNotify,
		restore: (notify: Notify) => void =
			(target) => this.editor.restoreDefaults(target),
	): SettingRow[] {
		const entries = new Map(buildEntries().map((entry) =>
			[entry.spec.id, entry]));
		const rows: SettingRow[] = [];
		const emitted = new Set<string>();
		for (const spec of this.specs) {
			if (spec.group === undefined) {
				const entry = entries.get(spec.id);
				if (entry !== undefined) rows.push(this.row(entry, notify));
				continue;
			}
			if (emitted.has(spec.group)) continue;
			emitted.add(spec.group);
			const group = this.groups.find((candidate) =>
				candidate.id === spec.group);
			if (group !== undefined) rows.push(this.groupRow(group, entries, notify));
		}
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
		build: (notify: Notify) => SettingRow[],
	): Promise<void> {
		const notify: Notify = ui?.notify
			? (message, kind) => ui.notify(message, kind)
			: this.stderrNotify;
		const rows = build(notify);
		if (mode === "tui" && typeof ui?.custom === "function") {
			try {
				await ui.custom((_tui, theme, _keybindings, done) => {
					this.theme = theme;
					const parents = new Map<string, string>();
					for (const spec of this.specs) {
						if (spec.group !== undefined) {
							parents.set(spec.id, spec.group);
						}
					}
					this.currentView = new SettingsDockView(rows, theme,
						onChange, () => done(undefined), notify, parents);
					return this.currentView;
				});
				return;
			} catch (err) {
				const reason = err instanceof Error ? err.message : String(err);
				notify(`${this.namespace.product}: settings presentation failed: ${reason}` +
					`\n\n${this.listing(rows)}`, "error");
				return;
			} finally {
				this.theme = PLAIN_THEME;
				this.currentView = undefined;
			}
		}
		this.printRows(rows);
	}

	/** One row: flags expose cycle values, everything else an editor. */
	private row(entry: SettingEntry, notify: Notify): SettingRow {
		const { spec } = entry;
		const resolved = entry.resolve();
		const pinnedBy = resolved.pinnedBy;
		const description = resolved.pinned && pinnedBy !== undefined
			? `${spec.description}. Read-only, set by ${pinnedBy}.`
			: spec.description;
		const base = {
			id: spec.id,
			label: spec.label,
			description,
			value: SettingCodec.displaySpec(spec, resolved.value),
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

	/** A group's parent row: its summary counts members away from default,
	 *  and its submenu is the member list. */
	private groupRow(
		group: SettingGroup,
		entries: ReadonlyMap<string, SettingEntry>,
		notify: Notify,
	): SettingRow {
		const members = this.specs.filter((spec) => spec.group === group.id);
		const changed = members.filter((spec) => {
			const entry = entries.get(spec.id);
			return entry !== undefined
				&& entry.resolve().value !== spec.defaultValue;
		}).length;
		return {
			id: group.id,
			label: group.label,
			description: group.description,
			value: changed === 0 ? "defaults" : `${changed} changed`,
			submenu: (_currentValue, done) => {
				const rows = members
					.map((spec) => entries.get(spec.id))
					.filter((entry): entry is SettingEntry => entry !== undefined)
					.map((entry) => this.row(entry, notify));
				const child = new SettingsDockView(rows, this.theme,
					() => {}, () => done(undefined), notify, new Map());
				this.currentView?.recordChild(group.id, child);
				return child;
			},
		};
	}

	/** The trailing action row: a confirmation submenu that deletes the
	 *  stored overrides. */
	private restoreRow(
		notify: Notify,
		restore: (notify: Notify) => void,
	): SettingRow {
		return {
			id: "restoreDefaults",
			label: "Restore default configuration",
			description: `Delete the stored ${this.namespace.key} overrides and return ` +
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
		return `${this.namespace.product}-settings:\n  `
			+ rows.map((row) => SettingCodec.formatRow(row))
				.join("\n  ");
	}
}
