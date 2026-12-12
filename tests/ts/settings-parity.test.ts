/**
 * pi-daemon — the dock resolves the same parity fixture as the service.
 *
 * The fixture lives in tests/fixtures and is read by settings_parity_test.py
 * too; one declaration, two runtimes, one expected value per row.
 */

import { readFileSync } from "node:fs";

import {
	assertEq,
	test,
	withEnv,
} from "./harness.ts";
import { SettingCodec } from "../../pi/extensions/settings/kit/codec.ts";
import { DAEMON_SETTINGS } from "../../pi/extensions/settings/declarations.ts";
import { SettingResolver } from "../../pi/extensions/settings/kit/resolver.ts";

interface ParityCase {
	name: string;
	env: Record<string, string>;
	stored: Record<string, unknown>;
	expect: Record<string, { value: unknown; pinnedBy?: string }>;
}

const CASES = JSON.parse(readFileSync(
	new URL("../fixtures/settings-parity.json", import.meta.url), "utf8",
)) as ParityCase[];

const VARIABLES = DAEMON_SETTINGS
	.flatMap((spec) => spec.env ?? [])
	.map((entry) => entry.name);

test("settings parity: the dock resolves the shared fixture", async () => {
	const resolver = new SettingResolver(DAEMON_SETTINGS);
	for (const entry of CASES) {
		const cleared = Object.fromEntries(
			VARIABLES.map((name) => [name, undefined]));
		await withEnv({ ...cleared, ...entry.env }, () => {
			for (const [id, want] of Object.entries(entry.expect)) {
				const spec = resolver.spec(id);
				const got = resolver.resolve(id, () => entry.stored);
				assertEq(got.value, want.value,
					`${entry.name}: ${id}`);
				assertEq(got.pinned, want.pinnedBy !== undefined,
					`${entry.name}: ${id} pin state`);
				if (want.pinnedBy !== undefined) {
					assertEq(got.pinnedBy, want.pinnedBy,
						`${entry.name}: ${id} pin`);
				}
				assertEq(
					SettingCodec.display(spec.kind, got.value),
					SettingCodec.display(spec.kind, want.value),
					`${entry.name}: ${id} displayed`,
				);
			}
		});
	}
});
