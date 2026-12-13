/**
 * The kit's Node worker: one test file, its registry, one result document.
 *
 * The supervisor launches this once per test file, in that file's own
 * process, and names the document's path in PI_TEST_RESULT_FILE — the one
 * name the Python side also declares, so no adapter reproduces the storage
 * layout. A repository's harness owns the registry; this worker owns only
 * the order of three steps — import the harness, import the file so its
 * cases register, run them — and the two facts the supervisor cannot
 * observe: the counts, and whether the loop must stay open while a case
 * waits.
 *
 * A case that awaits an unref'd timer would otherwise let the loop drain
 * and the process exit with cases unfinished. The referenced handle below
 * holds the loop open until the run settles, and a file that never settles
 * is ended by the supervisor's deadline, so a hung case fails its file
 * instead of passing it.
 *
 *   node --experimental-strip-types --experimental-transform-types \
 *     tests/kit/run-file.ts <harness> <test file>
 */

import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

type Skipped = {
	name: string;
	reason: string;
	kind: "unsupported" | "blocked";
	executed: boolean;
};

type Report = {
	ran: number;
	passed: number;
	failed: string[];
	skipped: Skipped[];
};

const RESULT_VARIABLE = "PI_TEST_RESULT_FILE";

function refuse(message: string): never {
	console.error(`pikit: ${message}`);
	process.exit(2);
}

const [harnessPath, filePath] = process.argv.slice(2);
if (!harnessPath || !filePath) {
	refuse("usage: run-file.ts <harness> <test file>");
}

const resultPath = process.env[RESULT_VARIABLE];
if (!resultPath) {
	refuse(`${RESULT_VARIABLE} is unset`);
}

const harness = await import(pathToFileURL(harnessPath).href);
harness.isolateHost?.();

const keepAlive = setInterval(() => undefined, 1 << 30);
let report: Report | undefined;
let problem: unknown;
try {
	await import(pathToFileURL(filePath).href);
	report = await harness.registry.runAll();
} catch (error) {
	problem = error;
} finally {
	clearInterval(keepAlive);
	harness.cleanupScratch?.();
}

if (report === undefined) {
	console.error(`pikit: ${filePath} did not report a suite`);
	if (problem instanceof Error) console.error(problem.stack ?? problem.message);
	else if (problem !== undefined) console.error(String(problem));
	process.exitCode = 2;
} else {
	writeFileSync(resultPath, JSON.stringify(report), {
		encoding: "utf8",
		flag: "wx",
	});
	process.exitCode = report.failed.length > 0 ? 1 : 0;
}
