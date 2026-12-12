/**
 * The settings kit — the presenter a product's settings command installs.
 *
 * One composition: one store, one declaration list, one resolver per read of specs(),
 * one editor and one dock. Everything product-specific arrives as the
 * namespace the caller declares.
 */

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";

import { SettingCodec } from "./codec.ts";
import { SettingsDock } from "./dock.ts";
import { SettingsEditor } from "./editor.ts";
import { SettingResolver } from "./resolver.ts";
import { SettingsStore } from "./store.ts";
import type {
	ApplyResult,
	Notify,
	SettingEntry,
	SettingKind,
	SettingRow,
	SettingGroup,
	SettingSpec,
	SettingsChange,
	SettingsNamespace,
} from "./types.ts";

export type {
	ApplyResult,
	SettingGroup,
	Notify,
	SettingKind,
	SettingRow,
	SettingSpec,
	SettingsChange,
	SubmenuDone,
	ViewTheme,
} from "./types.ts";

export class SettingsPresenter {
	private readonly store: SettingsStore;
	private readonly declarations: SettingSpec[];
	private readonly editor: SettingsEditor;
	private readonly dock: SettingsDock;

	constructor(
		file: {
			namespace: SettingsNamespace;
			settings: readonly SettingSpec[];
			groups: readonly SettingGroup[];
		},
		store: SettingsStore = new SettingsStore(file.namespace.key,
			file.settings),
	) {
		this.store = store;
		this.declarations = [...file.settings];
		const notify: Notify = (message) =>
			console.error(`${file.namespace.product}-settings: ${message}`);
		this.editor = new SettingsEditor(store, notify, (spec) => {
			if (spec.floorOf === undefined) return undefined;
			const floor = this.resolver().resolve(spec.floorOf,
				() => this.store.section()).value;
			return typeof floor === "number" ? floor : undefined;
		}, file.namespace.product);
		this.dock = new SettingsDock(this.editor, file.namespace,
			this.declarations, file.groups);
	}

	/** Every declared setting, in dock order. */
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

	/** Delete the stored overrides, reporting the outcome. */
	restoreDefaults(notify?: Notify): void {
		this.editor.restoreDefaults(notify);
	}

	/** Persist one accepted row value, or report why it was rejected. */
	apply(id: string, value: string): ApplyResult {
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

	/** A resolver over the current specs(), so an override reaches every
	 *  reader, including the editor's dependent-floor check. */
	private resolver(): SettingResolver {
		return new SettingResolver(this.specs());
	}

	private entries(): SettingEntry[] {
		const resolver = this.resolver();
		return this.specs().map((spec) => ({
			spec,
			resolve: () => resolver.resolve(spec.id,
				() => this.store.section()),
		}));
	}
}
