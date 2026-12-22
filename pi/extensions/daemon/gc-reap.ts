import { mkdirSync, readFileSync, watch } from "node:fs";
import { basename, dirname } from "node:path";

/** A GC reap request the daemon left for this session. */
interface GcReapRequest {
	id?: unknown;
	ts?: unknown;
	requestId?: unknown;
	run?: unknown;
	generation?: unknown;
	answers?: unknown;
}

/** Watches the daemon's per-session GC reap-request file and steers the
 *  agent to reap itself.
 *
 *  When a hosted session has been detached and model-idle past its reap
 *  window, the daemon writes <state>/reap-offers/<session>.json naming the run,
 *  its generation and the offer. This class watches the directory: on a
 *  request for its own run it steers one message telling the agent to call
 *  the daemon_gc_reap tool. Each offer fires once (per requestId): a watcher
 *  restart never re-asks a surfaced offer, a request for another run is
 *  ignored, and the tool only shuts the session down after the daemon
 *  positively answered. The watcher is session-scoped: stopped on
 *  session_shutdown and session switches, re-armed by the next session_start. */
export class GcReapWatcher {
	private watcher: ReturnType<typeof watch> | null = null;
	/** requestId of the offer already surfaced to the agent. */
	private surfaced: string | null = null;

	constructor(
		private readonly requestFile: string,
		private readonly request: (name: string, path: string,
			requestId: string, answers: string[]) => void,
		private readonly run: string = process.env.PI_DAEMON_RUN_ID || "",
		private readonly generation: string =
			process.env.PI_DAEMON_RUN_GENERATION || "",
	) {}

	/** Watch the request directory; a file written before this point
	 *  (between daemon write and watcher registration) is picked up by
	 *  the initial peek. No-op outside hosting (empty request path). */
	start(): void {
		if (!this.requestFile) return;
		this.stop();
		try {
			mkdirSync(dirname(this.requestFile), { recursive: true });
			this.watcher = watch(dirname(this.requestFile),
				(_event, filename) => {
					// filename can be null on some platforms: peek is
					// cheap and harmless, it reads only our own file.
					if (!filename || filename === basename(this.requestFile)) {
						this.peek();
					}
				});
			// Peek only after the watch is armed: the daemon writes each
			// request exactly once, so a write landing between an earlier
			// peek and the watch would be lost forever.
			this.peek();
		} catch {
			// Missing or unwatchable directory: the request is simply
			// never surfaced and the session stays (the daemon never
			// force-kills); we just never ask.
			this.watcher = null;
		}
	}

	/** Stop watching (session_shutdown / session switch): never leaves
	 *  a leaked watcher behind when the runtime is torn down. */
	stop(): void {
		if (this.watcher === null) return;
		try {
			this.watcher.close();
		} catch {
			// Already gone.
		}
		this.watcher = null;
	}

	get watching(): boolean {
		return this.watcher !== null;
	}

	/** Read the request file and surface a fresh offer exactly once. */
	private peek(): void {
		let record: GcReapRequest;
		try {
			record = JSON.parse(
				readFileSync(this.requestFile, "utf8")) as GcReapRequest;
		} catch {
			return; // gone or unreadable: nothing pending
		}
		const id = record.id, requestId = record.requestId;
		if (typeof id !== "string" || typeof requestId !== "string"
			|| !requestId) return;
		// A request belongs to this run only when it names it: an unhosted
		// runtime has no identity, and a successor must not answer its
		// predecessor's offer.
		if (!this.run || !this.generation) return;
		if (record.run !== this.run
			|| record.generation !== this.generation) return;
		if (requestId === this.surfaced) return;
		this.surfaced = requestId;
		const answers = Array.isArray(record.answers)
			? record.answers.filter((a): a is string => typeof a === "string") : [];
		this.request(id, this.requestFile, requestId, answers);
	}
}

/** True when the run that just settled was interrupted: pi records a
 *  user abort as `stopReason: "aborted"` on the assistant message it was
 *  producing, and `agent_settled` itself carries no payload. Only an
 *  unreadable branch reads as a clean finish - the record then says
 *  settled, which is the conservative claim: it never invents an abort. */
export function settledAborted(ctx?: any): boolean {
	try {
		const manager = ctx?.sessionManager;
		const entries: any[] = manager?.getBranch?.()
			?? manager?.getEntries?.() ?? [];
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i];
			if (entry?.type !== "message") continue;
			const message = entry.message;
			if (message?.role !== "assistant") continue;
			return message.stopReason === "aborted";
		}
	} catch {
		// A branch this extension cannot read is not evidence of an abort.
	}
	return false;
}
