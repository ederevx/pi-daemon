/**
 * pi-daemon — settings dock presenter.
 *
 * The composition `/daemon-settings` installs: one store, one declaration
 * list, one resolver, one editor and one dock.
 */

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";

import { SettingCodec } from "./codec.ts";
import { DAEMON_SETTINGS } from "./declarations.ts";
import { SettingsDock } from "./dock.ts";
import { SettingsEditor } from "./editor.ts";
import { SettingResolver } from "./setting-source.ts";
import { SettingsStore } from "./store.ts";
import type {
	ApplyResult,
	SettingEntry,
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
	private readonly resolver: SettingResolver;
	private readonly editor: SettingsEditor;
	private readonly dock: SettingsDock;

	constructor(
		store: SettingsStore = new SettingsStore(),
		private readonly declarations: SettingSpec[] = [...DAEMON_SETTINGS],
	) {
		this.store = store;
		this.resolver = new SettingResolver(this.declarations);
		this.editor = new SettingsEditor(store, SettingsDock.stderrNotify);
		this.dock = new SettingsDock(this.editor);
	}

	/** Every piDaemon setting, in dock order. */
	specs(): SettingSpec[] {
		return this.declarations;
	}

	/** The rows: every setting, then the trailing restore action. */
	rows(notify?: Notify): SettingRow[] {
		return this.dock.rows(
			() => this.entries(),
			notify,
			(target) => this.restoreDefaults(target),
		);
	}

	/** Delete the stored `piDaemon` overrides, reporting the outcome. */
	restoreDefaults(notify?: Notify): void {
		this.editor.restoreDefaults(notify);
	}

	/** Persist one accepted row value, or report why it was rejected. */
	apply(id: string, value: string): ApplyResult {
		const spec = this.specs().find((candidate) => candidate.id === id);
		if (spec?.floorOf !== undefined) {
			const floor = this.resolver.resolve(
				spec.floorOf, () => this.store.section()).value;
			const parsed = Number(value);
			if (typeof floor === "number" && Number.isFinite(parsed)
				&& parsed < floor) {
				return { error: `${spec.label}: enter a value of at least ` +
					`${floor}` };
			}
		}
		return this.editor.apply(id, value, () => this.entries());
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

	/** Bind each declared spec to the shared resolver. */
	private entries(): SettingEntry[] {
		const specs = this.specs();
		const resolver = new SettingResolver(specs);
		return specs.map((spec) => ({
			spec,
			resolve: () => resolver.resolve(spec.id, () => this.store.section()),
		}));
	}
}
