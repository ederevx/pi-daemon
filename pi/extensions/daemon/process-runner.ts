import type { ExecOptions } from "@earendil-works/pi-coding-agent";

import { PythonInterpreter } from "./interpreter.ts";

/** Launches a bundled Python console script through the OS launcher:
 *  POSIX execs the shebang'd file directly, while Windows has no shebang
 *  and must exec the (windowless) interpreter with the file as its first
 *  argument. One seam so every extension launches scripts identically. */
export class ProcessRunner {
	constructor(
		private readonly exec: (
			file: string,
			args: string[],
			options?: ExecOptions,
		) => Promise<any>,
		private readonly platform: string = process.platform,
		private readonly interpreter: () => string =
			() => new PythonInterpreter().windowless(),
	) {}

	/** Run `file` with `args` under this platform's launcher. */
	run(file: string, args: string[], options?: ExecOptions): Promise<any> {
		if (this.platform === "win32") {
			return this.exec(this.interpreter(), [file, ...args], options);
		}
		return this.exec(file, args, options);
	}
}
