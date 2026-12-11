import { mkdirSync, readdirSync, readFileSync, rmSync, watch } from "node:fs";
import { join } from "node:path";

/** A token-stamped reload request the daemon left for this session. */
interface ReloadSignal {
	token?: unknown;
	run?: unknown;
	generation?: unknown;
}

/** Watches the daemon's reload requests for this run and turns one into
 *  pi's own programmatic reload, without the daemon typing "/reload".
 *
 *  The daemon writes <state>/extensions-reload/<session>/<round>.json
 *  carrying that round's token, the run it is for (id and generation),
 *  and then waits briefly for the file to disappear. This class watches
 *  the directory and, for a request that names its own run, queues
 *  `/daemon-reload --signal <round>`; the handler then removes exactly
 *  that file and only then runs pi's own reload. Whichever side removes
 *  the file first owns the action - the daemon's claim is what lets it
 *  fall back to typing /reload - and a round's pathname is unique, so
 *  neither side can delete or answer another round's request. A request
 *  naming another run is left alone: a successor that took the session
 *  name must never answer its predecessor's reload. Consumed rounds
 *  never fire again, and the watcher is session-scoped: it is stopped on
 *  every session_shutdown and re-armed by the next session_start, which
 *  re-scans the directory so a round a reload left on disk is answered. */
export class HostedReloadWatcher {
	private watcher: ReturnType<typeof watch> | null = null;
	/** Token observed but not yet consumed by the reload command. */
	pendingToken: string | null = null;
	/** Last token actually consumed; a repeat can never fire twice. */
	private lastConsumed: string | null = null;

	constructor(
		private readonly signalDir: string,
		private readonly queueReload: (token: string) => void,
		private readonly run: string = process.env.PI_DAEMON_RUN_ID || "",
		private readonly generation: string =
			process.env.PI_DAEMON_RUN_GENERATION || "",
	) {}

	/** Watch the signal directory; a request written before this point
	 *  (between daemon write and watcher registration) is picked up by
	 *  the scan. No-op outside hosting (empty signal path). */
	start(): void {
		if (!this.signalDir) return;
		this.stop();
		try {
			mkdirSync(this.signalDir, { recursive: true });
			// Watch first, then scan: a request written between the two
			// is either already on disk for the scan or arrives as an
			// event, so neither order can lose it between them.
			this.watcher = watch(this.signalDir, () => this.peek());
			this.peek();
		} catch {
			this.watcher = null;
		}
	}

	/** Stop watching (session_shutdown): never leaves a leaked watcher
	 *  behind when the runtime is torn down for quit, reload, or a
	 *  session switch. */
	stop(): void {
		if (this.watcher === null) return;
		try {
			this.watcher.close();
		} catch {
			// Already gone.
		}
		this.watcher = null;
		this.pendingToken = null;
	}

	get watching(): boolean {
		return this.watcher !== null;
	}

	/** Read the requests and, for the first one for this run, record its
	 *  token and queue the command carrying it. The file stays on disk:
	 *  the removal is the daemon's consumption ack, so a command that
	 *  never runs degrades to the daemon's PTY-typing fallback instead of
	 *  a silently lost reload. */
	private peek(): void {
		for (const token of this.pendingTokens()) {
			this.pendingToken = token;
			this.queueReload(token);
			return;
		}
	}

	/** Every request for this run the session has not answered yet. */
	private pendingTokens(): string[] {
		let entries: string[];
		try {
			entries = readdirSync(this.signalDir);
		} catch {
			return []; // gone or unreadable: nothing pending
		}
		const tokens: string[] = [];
		for (const entry of entries) {
			if (!entry.endsWith(".json")) continue;
			const token = entry.slice(0, -".json".length);
			if (token === this.lastConsumed || token === this.pendingToken) {
				continue;
			}
			if (this.mine(this.readRequest(token))) tokens.push(token);
		}
		return tokens;
	}

	/** A request belongs to this run only when it names it: an unhosted
	 *  runtime has no identity and answers nothing. */
	private mine(request: ReloadSignal | null): boolean {
		if (request === null || !this.run || !this.generation) return false;
		return request.run === this.run
			&& request.generation === this.generation;
	}

	/** Consume the pending request: true only when this call removed the
	 *  file for exactly that token. The daemon may have claimed it first
	 *  (its fallback typed /reload instead), which answers false and
	 *  leaves the command inert. A removal that fails for any other
	 *  reason is not an acknowledgement: the file stays and the round is
	 *  not marked consumed, so a later peek may still answer it. */
	consume(token: string): boolean {
		if (token !== this.pendingToken) return false;
		this.pendingToken = null;
		try {
			rmSync(this.requestPath(token));
		} catch (err) {
			if ((err as { code?: string }).code === "ENOENT") {
				// The daemon claimed it first: it owns the action.
				this.lastConsumed = token;
			}
			return false;
		}
		this.lastConsumed = token;
		return true;
	}

	private requestPath(token: string): string {
		return join(this.signalDir, `${token}.json`);
	}

	private readRequest(token: string): ReloadSignal | null {
		try {
			return JSON.parse(
				readFileSync(this.requestPath(token), "utf8")) as ReloadSignal;
		} catch {
			return null;
		}
	}
}
