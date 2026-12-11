/** pi-daemon — one pi-rc launch and the daemon-failure mapping. */

import type { ExecOptions } from "@earendil-works/pi-coding-agent";

import { resolvePiRc, type ProcessRunner } from "../daemon.ts";
import { WaitCancelled } from "../tickets/wait-cancelled.ts";
import { DaemonUnavailable } from "./daemon-unavailable.ts";

type Result = Awaited<ReturnType<ProcessRunner["run"]>>;

export class PiRc {
	/** pi-rc exit codes: 4 = unreachable before any request landed (safe to
	 *  run the task locally); 7 = the request was sent but the outcome is
	 *  unknown - the daemon may have acted on it, so callers must adopt any
	 *  matching ticket instead of re-running. */
	private static readonly EXIT_NO_DAEMON = 4;
	private static readonly EXIT_AMBIGUOUS = 7;

	private readonly path = resolvePiRc();

	constructor(private readonly runner: ProcessRunner) {}

	/** One unchecked launch. */
	exec(args: string[], options?: ExecOptions): Promise<Result> {
		return this.runner.run(this.path, args, options);
	}

	/** Runs pi-rc and returns its stdout; throws DaemonUnavailable on an
	 *  unreachable daemon (exit 4) or a failed spawn. The daemon caps a
	 *  ticket-wait round trip itself (TICKET_MAX_WAIT), so no
	 *  client-side timeout is layered on top. */
	async run(args: string[], signal?: AbortSignal): Promise<string> {
		let result: Result;
		try {
			result = await this.exec(args, signal ? { signal } : undefined);
		} catch (exc) {
			// The caller's own cancellation is not a daemon failure: the
			// bound or the abort ended the request, so it surfaces as a
			// cancellation the wait loop understands.
			if (signal?.aborted) throw new WaitCancelled();
			throw new DaemonUnavailable(`pi-rc failed: ${String(exc)}`);
		}
		if (signal?.aborted) throw new WaitCancelled();
		if (result.code !== 0) throw PiRc.failure(result);
		return result.stdout || "";
	}

	private static failure(result: Result): DaemonUnavailable {
		if (result.code === PiRc.EXIT_NO_DAEMON) {
			return new DaemonUnavailable("background service is not running");
		}
		if (result.code === PiRc.EXIT_AMBIGUOUS) {
			return new DaemonUnavailable(
				"submit outcome unknown (connection lost mid-request)", true);
		}
		const detail = (result.stderr || result.stdout || "").trim();
		// A silent nonzero exit is an abnormal client death (signal,
		// OOM) whose request may already have landed daemon-side:
		// treat it as ambiguous so the caller never re-runs the
		// command locally behind a duplicate ticket.
		return detail
			? new DaemonUnavailable(detail)
			: new DaemonUnavailable(
				`pi-rc exit ${result.code} without output (abnormal death)`,
				true);
	}
}
