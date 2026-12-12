/** pi-daemon — the settings dock's shared shapes. */

import type { Component } from "@earendil-works/pi-tui";

/** The value shape a row edits, and how a submitted string is parsed. */
export type SettingKind = "flag" | "number" | "text" | "list";

/** The top-level settings namespace and the product name users see. */
export interface SettingsNamespace {
	key: string;
	product: string;
}

/** One variable that can supply a row, and the unit it arrives in. */
export interface SettingEnv {
	name: string;
	/** The value is divided by this before it reaches the row's unit. */
	divisor?: number;
}

/** The Python service field one row feeds, in the field's own unit. */
export interface SettingService {
	field: string;
	scale?: number;
}

/** One editable setting's identity and resolution data. */
export interface SettingSpec {
	id: string;
	label: string;
	description: string;
	kind: SettingKind;
	defaultValue: unknown;
	/** A numeric row that accepts only whole values. */
	integer?: boolean;
	/** Variables in precedence order; the first valid value wins. */
	env?: readonly SettingEnv[];
	/** A numeric row's hard upper bound: a longer window is a mistake. */
	max?: number;
	/** A numeric row's lower bound: the runtime clamps up to it. */
	floor?: number;
	/** A value below this is invalid, not clamped. */
	min?: number;
	/** Never below another row's effective value. */
	floorOf?: string;
	/** Stored keys that predate the canonical one, read in order. */
	legacyKeys?: readonly {
		key: string;
		convert?: (raw: unknown) => unknown;
	}[];
	/** The service field this row feeds; only service rows reach Python. */
	service?: SettingService;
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

/** One declaration bound to the resolver that reads its sources. */
export interface SettingEntry {
	spec: SettingSpec;
	resolve(): { value: unknown; pinned: boolean; pinnedBy?: string };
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
