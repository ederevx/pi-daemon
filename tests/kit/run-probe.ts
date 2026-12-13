/**
 * The kit's suite preflight: one repository's harness, asked once.
 *
 * A suite-level prerequisite — the host packages a repository's modules
 * import — belongs to the whole suite, not to a file of it: asked per file,
 * a missing package blocks every file and reports nothing about them.
 * The supervisor runs this before it submits any file, and the answer it
 * reads decides whether the files run at all.
 *
 *   node --experimental-strip-types --experimental-transform-types \
 *     tests/kit/run-probe.ts <harness>
 */

import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** The one member a harness may offer to answer this question. */
type Harness = {
	suitePreflight?: () => string | undefined;
};

/** The protocol name; the Python owner declares it, this side spells it. */
const RESULT_VARIABLE = "PI_TEST_RESULT_FILE";
const UNRUNNABLE = 2;

class SuiteProbe {
	constructor(
		private readonly harnessPath: string,
		private readonly resultPath: string,
	) {}

	/** Ask the harness; the status this process exits with. */
	async run(): Promise<number> {
		try {
			const harness = (await import(
				pathToFileURL(this.harnessPath).href
			)) as Harness;
			const reason = harness.suitePreflight?.() ?? "";
			writeFileSync(this.resultPath, JSON.stringify({ reason }), {
				encoding: "utf8",
				flag: "wx",
			});
			console.log(`pikit: ${this.harnessPath} ${reason || "may run"}`);
			return 0;
		} catch (error) {
			console.error(`pikit: ${this.harnessPath} did not answer`);
			if (error instanceof Error) console.error(error.stack ?? error.message);
			else console.error(String(error));
			return UNRUNNABLE;
		}
	}
}

const [harnessPath] = process.argv.slice(2);
const resultPath = process.env[RESULT_VARIABLE];
if (!harnessPath || !resultPath) {
	console.error(
		`pikit: usage: run-probe.ts <harness> with ${RESULT_VARIABLE} set`,
	);
	process.exit(UNRUNNABLE);
}

process.exitCode = await new SuiteProbe(harnessPath, resultPath).run();
