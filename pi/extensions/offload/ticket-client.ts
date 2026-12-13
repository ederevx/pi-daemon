/** pi-daemon — the pi-rc subprocess surface: one method per client
 *  command, framed by TicketFraming and launched by PiRc. */

import type { ProcessRunner } from "../daemon.ts";
import {
	RunStatePublisher,
	type RunState,
} from "../session-state/publisher.ts";
import { PiRc } from "./pi-rc.ts";
import { TicketFraming } from "./ticket-framing.ts";
import { TicketOutput } from "./ticket-output.ts";
import type { Ticket, TicketUsage } from "./ticket-record.ts";

export class TicketClient {
	/** Longest single ticket-wait round trip, in seconds. */
	static readonly WAIT_CHUNK_SECONDS = 300;

	private readonly piRc: PiRc;

	constructor(runner: ProcessRunner) {
		this.piRc = new PiRc(runner);
	}

	async submit(
		session: string,
		cwd: string,
		command: string,
		extraEnv: Record<string, string>,
		timeout?: number,
	): Promise<string> {
		return TicketFraming.submittedId(await this.piRc.run(
			TicketFraming.submitArgs(session, cwd, command, extraEnv, timeout)));
	}

	/** Publishes a run-state for a session daemon-side (pi-rc state),
	 *  best-effort: never throws, cosmetic when the daemon is down. The
	 *  publisher module owns the seq stamp, the abort flag and the
	 *  stop-at-a-quit rule shared with the backgrounding extension. */
	async setState(session: string, state: string, aborted = false,
		callId?: string): Promise<void> {
		// A blocking wait names its own invocation before the state that
		// reports it, so the record is never `waiting` without a reason.
		RunStatePublisher.shared.setWaiting(state === "waiting", callId);
		await RunStatePublisher.shared.publish(
			(args) => this.piRc.exec(args),
			session, state as RunState, aborted);
	}

	/** Blocks at most timeoutSeconds; timeout 0 is a status probe. */
	async wait(
		id: string,
		timeoutSeconds: number,
		signal?: AbortSignal,
	): Promise<Ticket> {
		return TicketFraming.record(await this.piRc.run(
			TicketFraming.waitArgs(id, timeoutSeconds), signal));
	}

	/** Fetches the final output text and usage from the daemon. */
	async getOutput(id: string): Promise<{
		ok: boolean;
		id: string;
		status: string;
		exit: number | null;
		output: string;
		usage?: TicketUsage;
	}> {
		const out = await this.piRc.run(["ticket-output", id, "--json"]);
		try {
			return JSON.parse(out.trim());
		} catch {
			return { ok: true, id, status: "unknown", exit: null, output: out };
		}
	}

	/** Reads one bounded chunk of the output log from `offset`; returns
	 *  the raw bytes and the offset to resume from. The offset reply is
	 *  base64 on the wire (pi-rc prints it verbatim), so binary output
	 *  survives the UTF-8 exec channel byte-faithfully and client
	 *  offsets stay true byte offsets. An empty chunk means the log
	 *  grew by nothing, so an incremental reader can poll for new bytes
	 *  without ever re-reading what it already has. */
	async outputFrom(
		id: string,
		offset: number,
		signal?: AbortSignal,
	): Promise<{ data: Buffer; next: number }> {
		return TicketFraming.chunk(await this.piRc.run(
			["ticket-output", id, String(offset)], signal), offset);
	}

	/** Reads the whole output log in bounded chunks. */
	outputAll(id: string, signal?: AbortSignal): Promise<string> {
		return TicketOutput.all(this, id, signal);
	}

	/** Drops a finished ticket (and its artifacts) from the store. */
	async remove(id: string): Promise<string> {
		await this.piRc.run(["ticket-remove", id]);
		return id;
	}

	async list(session?: string, signal?: AbortSignal): Promise<Ticket[]> {
		return TicketFraming.records(await this.piRc.run(
			TicketFraming.listArgs(session), signal));
	}

	async cancel(id: string): Promise<Ticket> {
		await this.piRc.run(["ticket-cancel", id]);
		return this.wait(id, 0);
	}
}
