import { spawnSync } from "node:child_process";

/** Resolves the Python interpreter and its windowless twin. */
export class PythonInterpreter {
	/** Resolve a Python interpreter without a platform branch. */
	resolve(): string {
		if (process.env.PYTHON) return process.env.PYTHON;
		for (const candidate of ["python3", "python", "py"]) {
			try {
				const probe = spawnSync(candidate, ["--version"], {
					stdio: "ignore",
					windowsHide: true,
				});
				if (probe.status === 0) return candidate;
			} catch {
				// try the next candidate
			}
		}
		return "python3";
	}

	/** The GUI-subsystem twin candidates for a Python interpreter, in
	 *  preference order. Mirrors pi-teams' WindowlessPython mapping so a
	 *  detached daemon never flashes a console window on Windows. */
	windowlessCandidates(interpreter: string): string[] {
		const lower = interpreter.toLowerCase();
		const candidates: string[] = [];
		if (lower.endsWith("python.exe")) {
			candidates.push(
				interpreter.slice(0, -"python.exe".length) + "pythonw.exe");
		} else if (lower.endsWith("python3.exe")) {
			candidates.push(
				interpreter.slice(0, -"python3.exe".length) + "pythonw.exe");
		}
		if (lower === "python" || lower === "python.exe") {
			candidates.push("pythonw");
		}
		if (lower === "py" || lower === "py.exe") candidates.push("pyw");
		candidates.push("pythonw");
		return candidates;
	}

	/** The windowless Python to launch the detached daemon with: the
	 *  GUI-subsystem twin of the resolved interpreter first, then the
	 *  windowless names, then the interpreter itself as a last resort. */
	windowless(): string {
		if (process.platform !== "win32") return this.resolve();
		const base = this.resolve();
		for (const candidate of this.windowlessCandidates(base)) {
			if (candidate === base) continue;
			try {
				const probe = spawnSync(candidate, ["-c", "pass"], {
					stdio: "ignore",
					windowsHide: true,
				});
				if (probe.status === 0) return candidate;
			} catch {
				// try the next candidate
			}
		}
		return base;
	}
}

/** The windowless candidates for one interpreter name. */
export function windowlessCandidates(interpreter: string): string[] {
	return new PythonInterpreter().windowlessCandidates(interpreter);
}
