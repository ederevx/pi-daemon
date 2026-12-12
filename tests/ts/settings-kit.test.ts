/**
 * pi-daemon — the settings kit's adapter.
 *
 * Registers the kit's copied conformance cases with this repository's
 * harness and checks every kit file against the manifest the release was
 * cut with.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { assertEq, test } from "./harness.ts";
import { kitCases } from "../../pi/extensions/settings/kit/cases.ts";

const KIT = new URL("../../pi/extensions/settings/kit/", import.meta.url);
const CASES = new URL("../../pi/extensions/settings/kit/cases.ts", import.meta.url);

interface Manifest {
	version: number;
	files: Record<string, string>;
	cases: string;
}

const MANIFEST = JSON.parse(readFileSync(new URL("MANIFEST.json", KIT),
	"utf8")) as Manifest;

test("settings kit: the copied files match the manifest", () => {
	assertEq(MANIFEST.version, 3, "manifest version");
	for (const [name, expected] of Object.entries(MANIFEST.files)) {
		const digest = createHash("sha256")
			.update(readFileSync(new URL(name, KIT)))
			.digest("hex");
		assertEq(digest, expected, `${name} matches the manifest`);
	}
	const cases = createHash("sha256")
		.update(readFileSync(CASES))
		.digest("hex");
	assertEq(cases, MANIFEST.cases, "the copied cases match the manifest");
});

for (const [name, run] of kitCases()) {
	test(`settings kit: ${name}`, run);
}
