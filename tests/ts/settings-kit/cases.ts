/**
 * The settings kit's conformance cases, copied byte for byte into every
 * product that carries the kit. Only node:assert and the kit's own modules
 * are imported, so each repository registers the same expectations through
 * its own test harness.
 */

import assert from "node:assert/strict";

import { SettingCodec } from "../../../pi/extensions/settings/kit/codec.ts";
import { DeclarationFile } from "../../../pi/extensions/settings/kit/declaration-file.ts";
import { SettingResolver } from "../../../pi/extensions/settings/kit/resolver.ts";
import { SettingsDock } from "../../../pi/extensions/settings/kit/dock.ts";
import { SettingsDockView } from "../../../pi/extensions/settings/kit/view.ts";
import type { SettingSpec } from "../../../pi/extensions/settings/kit/types.ts";

function spec(overrides: Partial<SettingSpec> = {}): SettingSpec {
	return {
		id: "row",
		label: "Row",
		description: "A row",
		kind: "number",
		defaultValue: 5,
		...overrides,
	};
}

function withVariables(
	values: Record<string, string | undefined>,
	run: () => void,
): void {
	const saved = new Map<string, string | undefined>();
	for (const [name, value] of Object.entries(values)) {
		saved.set(name, process.env[name]);
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	try {
		run();
	} finally {
		for (const [name, value] of saved) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
}

export function kitCases(): Array<[string, () => void | Promise<void>]> {
	return [
		["flags accept the shared spellings", () => {
			assert.equal(SettingCodec.flag(true), true);
			assert.equal(SettingCodec.flag(" ON "), true);
			assert.equal(SettingCodec.flag("no"), false);
			assert.equal(SettingCodec.flag(1), null);
			assert.equal(SettingCodec.flag("banana"), null);
		}],
		["numbers accept decimals only", () => {
			assert.equal(SettingCodec.number("1e1"), 10);
			assert.equal(SettingCodec.number(" 12 "), 12);
			assert.equal(SettingCodec.number("0x10"), null);
			assert.equal(SettingCodec.number("1_000"), null);
			assert.equal(SettingCodec.number(-1), null);
			assert.equal(SettingCodec.number(true), null);
		}],
		["a variable in order wins and pins", () => {
			const row = spec({
				env: [{ name: "KIT_TEST_FIRST" }, { name: "KIT_TEST_SECOND" }],
			});
			withVariables({
				KIT_TEST_FIRST: undefined,
				KIT_TEST_SECOND: "8",
			}, () => {
				const got = new SettingResolver([row]).resolve(row.id, () => ({}));
				assert.equal(got.value, 8);
				assert.equal(got.pinnedBy, "KIT_TEST_SECOND");
			});
		}],
		["an invalid variable falls to stored, then the default", () => {
			const row = spec({ env: [{ name: "KIT_TEST_ROW" }] });
			withVariables({ KIT_TEST_ROW: "-1" }, () => {
				const resolver = new SettingResolver([row]);
				assert.equal(resolver.resolve(row.id, () => ({ row: 3 })).value, 3);
				assert.equal(resolver.resolve(row.id, () => ({})).value, 5);
			});
		}],
		["a divisor converts before the bounds apply", () => {
			const row = spec({
				min: 1,
				env: [{ name: "KIT_TEST_BYTES", divisor: 1048576 }],
			});
			withVariables({ KIT_TEST_BYTES: "2097152" }, () => {
				assert.equal(
					new SettingResolver([row]).resolve(row.id, () => ({})).value, 2);
			});
			withVariables({ KIT_TEST_BYTES: "1" }, () => {
				assert.equal(
					new SettingResolver([row]).resolve(row.id, () => ({})).value, 5);
			});
		}],
		["a floor clamps and floorOf follows another row", () => {
			const base = spec({ id: "base", floor: 2 });
			const dependent = spec({ id: "dependent", floorOf: "base" });
			const resolver = new SettingResolver([base, dependent]);
			assert.equal(resolver.resolve("base", () => ({ base: 0 })).value, 2);
			assert.equal(
				resolver.resolve("dependent", () => ({ base: 9, dependent: 1 }))
					.value, 9);
		}],
		["the loader refuses a duplicate id", () => {
			assert.throws(() => DeclarationFile.parse({
				namespace: { key: "kit", product: "kit" },
				settings: [spec(), spec()],
			}));
		}],
		["the loader refuses a duplicate variable", () => {
			assert.throws(() => DeclarationFile.parse({
				namespace: { key: "kit", product: "kit" },
				settings: [
					spec({ env: [{ name: "KIT_TEST_DUP" }] }),
					spec({ id: "other", env: [{ name: "KIT_TEST_DUP" }] }),
				],
			}));
		}],
		["the loader refuses a service row with a dock-only rule", () => {
			assert.throws(() => DeclarationFile.parse({
				namespace: { key: "kit", product: "kit" },
				settings: [spec({ legacyKeys: [{ key: "old" }],
					service: { field: "row" } })],
			}));
		}],
		["a declared default must satisfy its own row", () => {
			assert.throws(() => DeclarationFile.parse({
				namespace: { key: "kit", product: "kit" },
				settings: [{
					id: "row", label: "Row", description: "A row",
					kind: "number", default: 5, min: 10,
				}],
			}));
		}],
		["a repository converter and format are injected", () => {
			const registry = {
				converters: {
					secondsFromMs: (raw: unknown) => Number(raw) / 1000,
					doubled: (raw: unknown) => Number(raw) * 2,
				},
				formats: {
					upper: {
						parse: (raw: string) => raw === "" ? null : raw.toUpperCase(),
						display: (value: unknown) => String(value),
					},
				},
			};
			const loaded = DeclarationFile.parse({
				namespace: { key: "kit", product: "kit" },
				settings: [
					{ id: "n", label: "N", description: "", kind: "number",
						integer: true, default: 1,
						env: [{ name: "KIT_TEST_DOUBLE", convert: "doubled" }] },
					{ id: "t", label: "T", description: "", kind: "text",
						default: "A", format: "upper",
						env: [{ name: "KIT_TEST_FORMAT" }] },
				],
			}, registry);
			withVariables({
				KIT_TEST_DOUBLE: "3",
				KIT_TEST_FORMAT: "abc",
			}, () => {
				const resolver = new SettingResolver(loaded.settings);
				assert.equal(resolver.resolve("n", () => ({})).value, 6);
				assert.equal(resolver.resolve("t", () => ({})).value, "ABC");
			});
		}],
		["an unknown converter or format is refused", () => {
			assert.throws(() => DeclarationFile.parse({
				namespace: { key: "kit", product: "kit" },
				settings: [{ id: "n", label: "N", description: "",
					kind: "number", default: 1,
					env: [{ name: "KIT_TEST_X", convert: "missing" }] }],
			}));
			assert.throws(() => DeclarationFile.parse({
				namespace: { key: "kit", product: "kit" },
				settings: [{ id: "t", label: "T", description: "",
					kind: "text", default: "a", format: "missing" }],
			}));
		}],
		["rationale is accepted and not surfaced", () => {
			const loaded = DeclarationFile.parse({
				namespace: { key: "kit", product: "kit" },
				settings: [{ id: "n", label: "N", description: "",
					kind: "number", default: 1, rationale: "because" }],
			});
			assert.equal(loaded.settings[0].description, "");
			assert.equal(loaded.settings[0].rationale, "because");
		}],
		["a group row summarizes its members and opens them", () => {
			const specs = [
				{ id: "a", label: "A", description: "", kind: "number" as const,
					defaultValue: 1, group: "g" },
				{ id: "b", label: "B", description: "", kind: "number" as const,
					defaultValue: 1, group: "g" },
			];
			const entries = specs.map((row) => ({
				spec: row,
				resolve: () => ({ value: row.id === "a" ? 2 : 1, pinned: false }),
			}));
			const editor = {
				input: () => ({ render: () => [], handleInput: () => {} }),
				restoreDefaults: () => {},
				confirmRestore: () => {},
				apply: () => ({ label: "" }),
			};
			const dock = new SettingsDock(
				editor as never,
				{ key: "kit", product: "kit" },
				specs,
				[{ id: "g", label: "Group", description: "Members" }],
			);
			const rows = dock.rows(() => entries);
			assert.equal(rows[0].id, "g");
			assert.equal(rows[0].value, "1 changed");
			const child = rows[0].submenu!("", () => {}) as unknown as
				{ render(width: number): string[] };
			assert.match(child.render(80).join("\n"), /A/);
		}],
		["the view keeps pi's visible-row cap", () => {
			assert.equal(SettingsDockView.VISIBLE_ROWS, 10);
			assert.equal(SettingsDockView.ACTIVATE_KEY, " ");
		}],
	];
}
