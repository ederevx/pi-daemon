/**
 * pi-daemon — settings dock presenter.
 *
 * One responsibility: own the `piDaemon` setting rows and present them in
 * pi's two-column settings layout, persisting accepted changes through
 * SettingsStore. Every row shows the effective value (env var, then the
 * settings file, then the built-in default) and is marked `(env-pinned)`
 * when its environment variable is set, because the file edit cannot win.
 * Flag rows cycle in place; number, text, and roots rows open an editor
 * seeded with the current value and validate on submit. Non-TUI modes
 * print the same rows to stderr.
 */

import {
	ExtensionInputComponent,
	ExtensionSelectorComponent,
} from "@earendil-works/pi-coding-agent";
import { delimiter } from "node:path";
import type { Component } from "@earendil-works/pi-tui";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { DaemonSettingsView } from "./view.ts";
import { SettingsStore } from "./store.ts";
import { DelegationPolicy } from "./delegation-policy.ts";

/** The value shape a row edits, and how a submitted string is parsed. */
export type SettingKind = "flag" | "number" | "text" | "list";

/** One editable setting's identity and resolution data. */
export interface SettingSpec {
	id: string;
	label: string;
	description: string;
	key: string;
	kind: SettingKind;
	defaultValue: unknown;
	env: string;
	legacyEnv?: string;
	/** A numeric row's hard upper bound: a longer window is a mistake. */
	max?: number;
	/** "off-word": any non-empty env value wins and only "off" disables
	 *  (the offload extension's PI_OFFLOAD contract). */
	envMode?: "off-word";
}

/** One rendered row: a flag cycles `values`, anything else has `submenu`. */
export interface SettingRow {
	id: string;
	label: string;
	description: string;
	value: string;
	values?: string[];
	submenu?: (currentValue: string, done: SubmenuDone) => Component;
}

/** The SettingsList submenu completion callback. */
export type SubmenuDone = (
	selectedValue?: string,
	options?: { navigateTo?: string },
) => void;

/** Reports an accepted in-place value change for one row. */
export type SettingsChange = (id: string, value: string) => void;

/** How the presenter surfaces validation errors. */
export type Notify = (
	message: string,
	kind: "info" | "warning" | "error",
) => void;

/** The subset of pi's Theme the view styles with. */
export interface ViewTheme {
	fg(color: "accent" | "muted" | "dim" | "border", text: string): string;
}

/** The result of applying one change: the row label, or an error. */
export type ApplyResult = { label: string } | { error: string };

/** Settings owned by the daemon: they take effect on its next restart. */
export class DaemonSettingsPresenter {
	constructor(private readonly store: SettingsStore = new SettingsStore()) {}

	/** Every piDaemon setting, in dock order. */
	specs(): SettingSpec[] {
		return [
			this.number("sessionReapIdleHours", "Session reap idle (h)",
				"Ask detached model-idle hosted sessions to exit after this many hours; 0 disables",
				"PI_DAEMON_SESSION_REAP_IDLE_HOURS", 1),
			this.boundedNumber("gcIdleHours", "Store retention (h)",
				"Age limit for stopped records and unheld conversations; 0 disables",
				"PI_DAEMON_GC_IDLE_HOURS", 168, 168),
			this.number("reloadSignalGraceSeconds", "Reload signal grace",
				"Wait for an in-session reload signal before typing /reload",
				"PI_PTYD_RELOAD_SIGNAL_GRACE", 2),
			{
				id: "transcriptIndex", label: "Conversation index",
				description: "Keep a .jsonl.idx sidecar so a reader avoids a full parse",
				key: "transcriptIndex", kind: "flag", defaultValue: true,
				env: "PI_PTYD_TRANSCRIPT_INDEX",
			},
			this.number("transcriptIndexIntervalSeconds",
				"Conversation index interval", "Index poll cadence",
				"PI_PTYD_TRANSCRIPT_INDEX_INTERVAL", 3),
			this.number("transcriptIndexMaxMb", "Conversation index cap (MB)",
				"Skip/rebuild an index larger than this",
				"PI_PTYD_TRANSCRIPT_INDEX_MAX_MB", 4),
			this.number("transcriptIndexMaxLineMb",
				"Conversation index max line (MB)",
				"Longest conversation line to cover",
				"PI_PTYD_TRANSCRIPT_INDEX_MAX_LINE_MB", 16),
			{
				id: "offload.enabled", label: "Offload enabled",
				description: "Enable bash offloading",
				key: "offload.enabled", kind: "flag", defaultValue: true,
				env: "PI_OFFLOAD", envMode: "off-word",
			},
			{
				id: "delegation.enabled", label: "Delegation gate",
				description: "Require a delegation assessment before implementation tools",
				key: "delegation.enabled", kind: "flag", defaultValue: true,
				env: "PI_DELEGATION_GATE", envMode: "off-word",
			},
			this.boundedNumber("delegation.bandPercent", "Delegation band (%)",
				"Ask again after the work grows by this share of the model's window; 0 asks once",
				"PI_DELEGATION_BAND_PERCENT", DelegationPolicy.BAND_PERCENT,
				DelegationPolicy.MAX_PERCENT),
			this.boundedNumber("delegation.largePercent", "Delegation size (%)",
				"Split a task only once the context in use reaches this share of the model's window; 0 counts every task as large",
				"PI_DELEGATION_LARGE_PERCENT", DelegationPolicy.LARGE_PERCENT,
				DelegationPolicy.MAX_PERCENT),
		];
	}

	/** The rows: every setting, then the trailing restore action. */
	rows(notify: Notify = DaemonSettingsPresenter.stderrNotify): SettingRow[] {
		const rows = this.specs().map((spec) => this.row(spec, notify));
		rows.push(this.restoreRow(notify));
		return rows;
	}

	/** Delete the stored `piDaemon` overrides, reporting the outcome. */
	restoreDefaults(notify: Notify = DaemonSettingsPresenter.stderrNotify): void {
		try {
			this.store.reset();
			notify("Restored pi-daemon default configuration; options pinned " +
				"by an environment variable still win.", "info");
		} catch (err) {
			notify(err instanceof Error ? err.message : String(err), "error");
		}
	}

	/** Persist one accepted row value, or report why it was rejected. */
	apply(id: string, value: string): ApplyResult {
		const spec = this.specs().find((candidate) => candidate.id === id);
		if (!spec) return { error: `unknown pi-daemon setting: ${id}` };
		const parsed = DaemonSettingsPresenter.parse(spec.kind, value);
		if (parsed === null) {
			return { error: `${spec.label}: ${DaemonSettingsPresenter.hint(spec.kind)}` };
		}
		if (!DaemonSettingsPresenter.within(spec, parsed)) {
			return { error: `${spec.label}: ${DaemonSettingsPresenter.bound(spec)}` };
		}
		try {
			this.store.set(spec.key, parsed);
		} catch (err) {
			return { error: err instanceof Error ? err.message : String(err) };
		}
		return { label: spec.label };
	}

	/** Present the rows in pi's settings view when a TUI is available,
	 *  otherwise list them on stderr. A render failure falls back to the
	 *  listing so the command never breaks a session. */
	/** Present the rows in pi's settings view when a TUI is available,
	 *  otherwise list them on stderr. A failed presentation reports why above
	 *  the listing, because a silent fallback reads as the command doing
	 *  nothing. */
	async present(
		ui: ExtensionUIContext | undefined,
		mode: string | undefined,
		onChange: SettingsChange,
	): Promise<void> {
		const notify: Notify = ui?.notify
			? (message, kind) => ui.notify(message, kind)
			: DaemonSettingsPresenter.stderrNotify;
		const rows = this.rows(notify);
		if (mode === "tui" && typeof ui?.custom === "function") {
			try {
				await ui.custom((_tui, theme, _keybindings, done) =>
					new DaemonSettingsView(rows, theme, onChange,
						() => done(undefined), notify));
				return;
			} catch (err) {
				const reason = err instanceof Error ? err.message : String(err);
				notify(`pi-daemon: settings presentation failed: ${reason}\n\n${this.listing(rows)}`, "error");
				return;
			}
		}
		this.printRows(rows);
	}

	/** One row: flags expose cycle values, everything else an editor. */
	private row(spec: SettingSpec, notify: Notify): SettingRow {
		const base = {
			id: spec.id,
			label: this.pinned(spec) ? `${spec.label} (env-pinned)` : spec.label,
			description: spec.description,
			value: DaemonSettingsPresenter.display(spec.kind,
				this.effective(spec)),
		};
		if (spec.kind === "flag") return { ...base, values: ["off", "on"] };
		return {
			...base,
			submenu: (currentValue, done) =>
				this.editor(spec, currentValue, done, notify),
		};
	}

	/** The trailing action row: a confirmation submenu that deletes the
	 *  stored `piDaemon` overrides. */
	private restoreRow(notify: Notify): SettingRow {
		return {
			id: "restoreDefaults",
			label: "Restore default configuration",
			description: "Delete the stored piDaemon overrides and return every " +
				"option to its built-in default. Options pinned by an environment " +
				"variable still win.",
			value: "",
			submenu: (_currentValue, done) => this.confirmRestore(done, notify),
		};
	}

	/** The restore confirmation selector; either answer closes the row. */
	private confirmRestore(done: SubmenuDone, notify: Notify): Component {
		return new ExtensionSelectorComponent(
			"Restore default configuration?",
			["Restore defaults", "Cancel"],
			(option) => {
				if (option === "Restore defaults") this.restoreDefaults(notify);
				done();
			},
			() => done(),
		);
	}

	/** The seeded text editor for one non-flag row. */
	private editor(
		spec: SettingSpec,
		currentValue: string,
		done: SubmenuDone,
		notify: Notify,
	): Component {
		const submit = (raw: string): void => {
			const parsed = DaemonSettingsPresenter.parse(spec.kind, raw);
			if (parsed === null) {
				notify(`${spec.label}: ${DaemonSettingsPresenter.hint(spec.kind)}`,
					"error");
				return;
			}
			if (!DaemonSettingsPresenter.within(spec, parsed)) {
				notify(`${spec.label}: ${DaemonSettingsPresenter.bound(spec)}`,
					"error");
				return;
			}
			done(DaemonSettingsPresenter.display(spec.kind, parsed));
		};
		return new ExtensionInputComponent(spec.label, spec.description, submit,
			() => done(undefined), { initialValue: currentValue });
	}

	/** The effective value: env, then the settings file, then a legacy
	 *  env var, then the built-in default, each parsed and validated. */
	private effective(spec: SettingSpec): unknown {
		const envRaw = this.envValue(spec);
		if (envRaw !== undefined) {
			if (spec.envMode === "off-word") return envRaw !== "off";
			const parsed = DaemonSettingsPresenter.valid(spec,
				DaemonSettingsPresenter.parse(spec.kind, envRaw));
			if (parsed !== null) return parsed;
		}
		const stored = DaemonSettingsPresenter.lookup(this.store.section(),
			spec.key);
		if (stored !== undefined && stored !== "") {
			const parsed = DaemonSettingsPresenter.valid(spec,
				DaemonSettingsPresenter.parse(spec.kind, stored));
			if (parsed !== null) return parsed;
		}
		const legacyRaw = this.legacyValue(spec);
		if (legacyRaw !== undefined) {
			const parsed = DaemonSettingsPresenter.valid(spec,
				DaemonSettingsPresenter.parse(spec.kind, legacyRaw));
			if (parsed !== null) return parsed;
		}
		return spec.defaultValue;
	}

	/** Whether the row's environment variable currently wins. */
	private pinned(spec: SettingSpec): boolean {
		for (const raw of [this.envValue(spec), this.legacyValue(spec)]) {
			if (raw === undefined) continue;
			if (spec.envMode === "off-word") return true;
			if (DaemonSettingsPresenter.valid(spec,
				DaemonSettingsPresenter.parse(spec.kind, raw)) !== null) {
				return true;
			}
		}
		return false;
	}

	/** The spec's primary env value, undefined when unset or empty. */
	private envValue(spec: SettingSpec): string | undefined {
		const raw = process.env[spec.env];
		return raw === undefined || raw === "" ? undefined : raw;
	}

	/** The spec's legacy env value, undefined when absent or empty. */
	private legacyValue(spec: SettingSpec): string | undefined {
		if (!spec.legacyEnv) return undefined;
		const raw = process.env[spec.legacyEnv];
		return raw === undefined || raw === "" ? undefined : raw;
	}

	/** Print the rows to stderr for non-UI modes. */
	private printRows(rows: SettingRow[]): void {
		console.error(this.listing(rows));
	}

	/** The rows as a plain listing, shared by stderr and the failure notice. */
	private listing(rows: SettingRow[]): string {
		return "pi-daemon-settings:\n  "
			+ rows.map((row) => DaemonSettingsPresenter.formatRow(row))
				.join("\n  ");
	}

	/** A spec for a numeric row (the common case). */
	private number(
		id: string,
		label: string,
		description: string,
		env: string,
		defaultValue: number,
		legacyEnv?: string,
		key: string = id,
	): SettingSpec {
		return {
			id, label, description, key, kind: "number",
			defaultValue, env, legacyEnv,
		};
	}

	/** A numeric row with a hard upper bound. */
	private boundedNumber(
		id: string,
		label: string,
		description: string,
		env: string,
		defaultValue: number,
		max: number,
	): SettingSpec {
		return { ...this.number(id, label, description, env, defaultValue), max };
	}

	/** A parsed value the spec accepts, or null when it breaks a bound. */
	private static valid(spec: SettingSpec, parsed: unknown): unknown {
		if (parsed === null) return null;
		return DaemonSettingsPresenter.within(spec, parsed) ? parsed : null;
	}

	/** Whether a parsed value sits inside every bound the spec declares. */
	private static within(spec: SettingSpec, parsed: unknown): boolean {
		if (spec.max === undefined || typeof parsed !== "number") return true;
		return parsed <= spec.max;
	}

	/** The message for a value past the row's upper bound. */
	private static bound(spec: SettingSpec): string {
		return `enter a value no greater than ${spec.max}`;
	}

	/** Parse a submitted or stored value, null when invalid. Numbers
	 *  must be finite and non-negative; text must be non-empty; lists
	 *  split on the platform path separator and drop empty entries. */
	static parse(kind: SettingKind, raw: unknown): unknown {
		if (kind === "flag") {
			if (typeof raw === "boolean") return raw;
			const text = String(raw).trim().toLowerCase();
			if (["1", "true", "yes", "on"].includes(text)) return true;
			if (["0", "false", "no", "off"].includes(text)) return false;
			return null;
		}
		if (kind === "number") {
			if (raw === null || raw === undefined || typeof raw === "boolean") {
				return null;
			}
			const value = Number(raw);
			return Number.isFinite(value) && value >= 0 ? value : null;
		}
		if (kind === "text") {
			return typeof raw === "string" && raw !== "" ? raw : null;
		}
		if (typeof raw === "string") {
			const items = raw.split(delimiter).filter(Boolean);
			return items.length > 0 ? items : null;
		}
		if (Array.isArray(raw)) {
			const items = raw.filter(
				(item) => typeof item === "string" && item !== "");
			return items.length > 0 ? items : null;
		}
		return null;
	}

	/** A parsed value rendered for display (and for the list editor). */
	static display(kind: SettingKind, value: unknown): string {
		if (kind === "flag") return value ? "on" : "off";
		if (kind === "list" && Array.isArray(value)) {
			return value.join(delimiter);
		}
		return String(value);
	}

	/** The validation message for an invalid submission. */
	static hint(kind: SettingKind): string {
		if (kind === "number") return "enter a finite number >= 0";
		if (kind === "text") return "enter a non-empty value";
		if (kind === "list") return `enter paths separated by "${delimiter}"`;
		return "enter on or off";
	}

	/** One row in the fallback listing's single-line layout. */
	static formatRow(row: SettingRow): string {
		return `${row.label}: ${row.description} — current: ${row.value}`;
	}

	/** Read a dotted key out of a nested object. */
	static lookup(
		section: Record<string, unknown>,
		key: string,
	): unknown {
		let cursor: unknown = section;
		for (const part of key.split(".")) {
			if (!cursor || typeof cursor !== "object" || Array.isArray(cursor)) {
				return undefined;
			}
			cursor = (cursor as Record<string, unknown>)[part];
		}
		return cursor;
	}

	/** The default error surface outside the TUI. */
	private static stderrNotify: Notify = (message) => {
		console.error(`pi-daemon-settings: ${message}`);
	};
}
