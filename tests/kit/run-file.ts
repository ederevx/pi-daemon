/**
 * The kit's Node worker: one test file, its registry, one result document.
 *
 * The supervisor launches this once per test file, in that file's own
 * process, and names the document's path in PI_TEST_RESULT_FILE — the one
 * name the Python side also declares, so no adapter reproduces the storage
 * layout. A repository's harness owns the registry; this worker owns only
 * the three steps that execute the file — import the harness, import the
 * file so its cases register, run them — and the two facts the supervisor
 * cannot observe: the counts, and whether the loop must stay open while a
 * case waits.
 *
 * A case that awaits an unref'd timer would otherwise let the loop drain
 * and the process exit with cases unfinished. A referenced port holds the
 * loop open until the run settles, and a file that never settles is ended
 * by the supervisor's deadline, so a hung case fails its file instead of
 * passing it. A suite that did settle exits on its own document: a handle
 * the file left behind must not turn a written report into a deadline kill.
 *
 *   node --experimental-strip-types --experimental-transform-types \
 *     tests/kit/run-file.ts <harness> <test file>
 */

import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";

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

type Harness = {
	registry: { runAll: () => Promise<Report> };
	isolateHost?: () => void;
	cleanupScratch?: () => void;
	/** Why this file cannot run here, or nothing; asked before it loads. */
	preflight?: () => string | undefined;
};

/** The protocol name; the Python owner declares it, this side spells it. */
const RESULT_VARIABLE = "PI_TEST_RESULT_FILE";
const UNRUNNABLE = 2;

class FileWorker {
	constructor(
		private readonly harnessPath: string,
		private readonly filePath: string,
		private readonly resultPath: string,
	) {}

	/** Run the file; the status this process exits with. */
	async run(): Promise<number> {
		const keepAlive = new MessageChannel();
		keepAlive.port1.ref();
		let harness: Harness | undefined;
		let report: Report | undefined;
		let problem: unknown;
		try {
			harness = (await import(pathToFileURL(this.harnessPath).href)) as Harness;
			harness.isolateHost?.();
			const blocked = harness.preflight?.();
			if (blocked !== undefined) {
				report = this.blocked(blocked);
			} else {
				await import(pathToFileURL(this.filePath).href);
				report = await harness.registry.runAll();
			}
		} catch (error) {
			problem = error;
		} finally {
			keepAlive.port1.close();
			keepAlive.port2.close();
			harness?.cleanupScratch?.();
		}
		if (report === undefined) return this.diagnose(problem);
		writeFileSync(this.resultPath, JSON.stringify(report), {
			encoding: "utf8",
			flag: "wx",
		});
		return report.failed.length > 0 ? 1 : 0;
	}

	/** One case this host cannot exercise, reported rather than crashed. */
	private blocked(reason: string): Report {
		console.log(`pikit: ${this.filePath} blocked (${reason})`);
		return {
			ran: 1,
			passed: 0,
			failed: [],
			skipped: [
				{
					name: this.filePath,
					reason,
					kind: "blocked",
					executed: true,
				},
			],
		};
	}

	/** Say why no document exists, so the log carries the diagnosis. */
	private diagnose(problem: unknown): number {
		console.error(`pikit: ${this.filePath} did not report a suite`);
		if (problem instanceof Error) console.error(problem.stack ?? problem.message);
		else if (problem !== undefined) console.error(String(problem));
		return UNRUNNABLE;
	}
}

function refuse(message: string): never {
	console.error(`pikit: ${message}`);
	process.exit(UNRUNNABLE);
}

const [harnessPath, filePath] = process.argv.slice(2);
if (!harnessPath || !filePath) {
	refuse("usage: run-file.ts <harness> <test file>");
}

const resultPath = process.env[RESULT_VARIABLE];
if (!resultPath) {
	refuse(`${RESULT_VARIABLE} is unset`);
}

process.exit(await new FileWorker(harnessPath, filePath, resultPath).run());
