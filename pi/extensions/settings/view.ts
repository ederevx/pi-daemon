/**
 * pi-daemon — settings dock view.
 *
 * One responsibility: render the presenter's rows through pi's own
 * two-column SettingsList (padded label | current value, the selected
 * row's description below) framed by DynamicBorder, and forward keyboard
 * input to the list. Rows are flat: the standard forbids heading rows, so
 * related options sit together under one label prefix and search reaches
 * every one of them. Pure presentation: it owns no persistence and reports
 * accepted in-place changes to the caller's callback.
 */

import {
	Container,
	SettingsList,
	type SettingItem,
	type SettingsListTheme,
} from "@earendil-works/pi-tui";
import type { Component } from "@earendil-works/pi-tui";
import { DynamicBorder } from "@earendil-works/pi-coding-agent";
import type { Notify, SettingRow, SettingsChange, ViewTheme } from "./types.ts";

export class DaemonSettingsView extends Container {
	/** pi's visible-row cap, the same one /settings uses. */
	static readonly VISIBLE_ROWS = 10;
	/** SettingsList activates the selected row on Space while the search
	 *  query is empty, independent of tui.select.confirm. */
	static readonly ACTIVATE_KEY = " ";

	private readonly list: SettingsList;
	private readonly ids: ReadonlySet<string>;
	private pane: Component | undefined;
	private readonly onFailure: Notify;

	constructor(
		rows: readonly SettingRow[],
		theme: ViewTheme,
		onChange: SettingsChange,
		onCancel: () => void,
		onFailure: Notify = () => {},
	) {
		super();
		this.onFailure = onFailure;
		this.ids = new Set(rows.map((row) => row.id));
		const items = rows.map((row) => this.toItem(row));
		this.list = new SettingsList(
			items,
			Math.min(items.length, DaemonSettingsView.VISIBLE_ROWS),
			DaemonSettingsView.themeFor(theme),
			onChange,
			onCancel,
			{ enableSearch: true },
		);
		const border = (text: string): string => theme.fg("border", text);
		this.addChild(new DynamicBorder(border));
		this.addChild(this.list);
		this.addChild(new DynamicBorder(border));
	}

	/** Forward focus input to the list; the Container base has none. */
	handleInput(data: string): void {
		try {
			this.list.handleInput(data);
		} catch (err) {
			this.onFailure(
				err instanceof Error ? err.message : String(err), "error");
		}
	}

	/** Move the selection to a row id. An unknown id is a caller defect,
	 *  not a no-op that leaves the wrong row selected. */
	selectItem(id: string): void {
		if (!this.ids.has(id)) throw new Error(`no settings row: ${id}`);
		this.list.selectItem(id);
	}

	/** Select a row and activate it the way a keyboard would. */
	activate(id: string): void {
		this.selectItem(id);
		this.handleInput(DaemonSettingsView.ACTIVATE_KEY);
	}

	/** The editor or confirmation pane SettingsList is showing, if any. */
	openPane(): Component | undefined {
		return this.pane;
	}

	/** One leaf item: flags cycle, everything else opens an editor. */
	private toItem(row: SettingRow): SettingItem {
		const item: SettingItem = {
			id: row.id,
			label: row.label,
			description: row.description,
			currentValue: row.value,
		};
		if (row.values) {
			item.values = row.values;
			return item;
		}
		if (row.submenu) {
			const build = row.submenu;
			item.submenu = (currentValue, done) => {
				const pane = build(currentValue, (value, options) => {
					this.pane = undefined;
					done(value, options);
				});
				this.pane = pane;
				return pane;
			};
		}
		return item;
	}

	/** pi's settings palette, built from the injected theme (jiti-safe). */
	private static themeFor(theme: ViewTheme): SettingsListTheme {
		return {
			label: (text, selected) =>
				selected ? theme.fg("accent", text) : text,
			value: (text, selected) =>
				selected ? theme.fg("accent", text) : theme.fg("muted", text),
			description: (text) => theme.fg("dim", text),
			cursor: theme.fg("accent", "→ "),
			hint: (text) => theme.fg("dim", text),
		};
	}
}
