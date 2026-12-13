/**
 * pi-daemon — one held comms tool call.
 *
 * Links the caller's abort, publishes the waiting state, streams the
 * family's own tick, and yields the moment a queued message arrives. The
 * object is created per call and owns its own timers, so a second hold
 * cannot see the first one's state.
 */

export interface CommsHoldOptions {
	/** Report that this invocation blocks, or stops blocking, so the state a
	 *  peer sees names the call it is waiting on. */
	setWaitState?: (waiting: boolean, callId?: string) => void;
	/** The tool window's update cadence, resolved from the settings. */
	waitUpdateMs: number;
}

export class CommsHold {
	readonly startedAt = performance.now();
	private readonly controller = new AbortController();
	private yielded = false;
	private deadlineTimer: ReturnType<typeof setTimeout> | undefined;
	private expiredByDeadline = false;

	constructor(
		private readonly caller: AbortSignal | undefined,
		private readonly ctx: { hasPendingMessages?: () => boolean } | undefined,
		private readonly options: CommsHoldOptions,
	) {}

	/** Why a hold may not begin: queued mail first, then a caller abort. */
	static refused(
		caller: AbortSignal | undefined,
		ctx: { hasPendingMessages?: () => boolean } | undefined,
	): "yield" | "abort" | undefined {
		if (ctx?.hasPendingMessages?.()) return "yield";
		return caller?.aborted ? "abort" : undefined;
	}

	elapsed(): number {
		return performance.now() - this.startedAt;
	}

	/** Cut this hold, and the invocation it waits on, at an absolute moment:
	 *  the bound covers CLI startup and socket setup too, not only the
	 *  daemon's own hold. */
	setDeadline(deadline: number): void {
		this.clearDeadline();
		this.deadlineTimer = setTimeout(() => {
			this.expiredByDeadline = true;
			this.controller.abort();
		}, Math.max(0, Math.ceil(deadline - performance.now())));
	}

	/** Whether the deadline, not the caller, ended this hold. */
	expired(): boolean {
		return this.expiredByDeadline;
	}

	/** Why the hold ended early, once `run` returned. */
	stopped(): "yield" | "abort" | undefined {
		if (this.yielded) return "yield";
		return this.caller?.aborted ? "abort" : undefined;
	}

	async run<T>(
		tick: () => void,
		work: (signal: AbortSignal) => Promise<T>,
	): Promise<T> {
		const onAbort = () => this.controller.abort();
		if (this.caller?.aborted) onAbort();
		else this.caller?.addEventListener("abort", onAbort, { once: true });
		const timer = setInterval(() => {
			if (this.ctx?.hasPendingMessages?.()) {
				this.yielded = true;
				this.controller.abort();
				return;
			}
			tick();
		}, this.options.waitUpdateMs);
		this.options.setWaitState?.(true);
		try {
			return await work(this.controller.signal);
		} finally {
			clearInterval(timer);
			this.clearDeadline();
			this.caller?.removeEventListener("abort", onAbort);
			this.options.setWaitState?.(false);
		}
	}

	private clearDeadline(): void {
		if (this.deadlineTimer !== undefined) clearTimeout(this.deadlineTimer);
		this.deadlineTimer = undefined;
	}
}
