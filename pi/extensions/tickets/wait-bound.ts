/**
 * pi-daemon — when one wait ends.
 *
 * The bound governs the whole loop, not just the check: the pause asks
 * only for the remaining time, and an in-flight status or output request
 * is cancelled at expiry. A stop check at the polling cadence aborts
 * while a request is pending, so a hung reply cannot outlive the bound;
 * an unbounded watch stops on abort or a queued message alone.
 */

export interface WaitLimits {
	/** Total seconds to wait; a probe-only call passes 0. */
	bound: number;
	signal?: AbortSignal;
	shouldYield?: () => boolean;
}

export class WaitBound {
	private readonly started = performance.now();
	private readonly cancel = new AbortController();
	private readonly forwardAbort = (): void => this.cancel.abort();
	private stopTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(
		private readonly limits: WaitLimits,
		private readonly pollMs: number,
	) {}

	/** Aborts every in-flight request once the wait must end. */
	get signal(): AbortSignal {
		return this.cancel.signal;
	}

	/** Starts cancelling: the caller's abort, then the stop checks. */
	begin(): void {
		const signal = this.limits.signal;
		signal?.addEventListener("abort", this.forwardAbort, { once: true });
		if (signal?.aborted) this.forwardAbort();
		this.checkStop();
	}

	end(): void {
		clearTimeout(this.stopTimer);
		this.limits.signal?.removeEventListener("abort", this.forwardAbort);
		this.cancel.abort();
	}

	/** Seconds since the wait began. */
	elapsed(): number {
		return (performance.now() - this.started) / 1000;
	}

	stopped(): boolean {
		return this.expired()
			|| (this.limits.signal?.aborted ?? false)
			|| (this.limits.shouldYield?.() ?? false);
	}

	/** Sleeps one poll or the time left, waking at once on the caller's
	 *  abort; never a busy wait. */
	pause(): Promise<void> {
		const ms = Math.max(0, Math.min(this.pollMs, this.remaining()));
		const signal = this.limits.signal;
		if (ms <= 0 || signal?.aborted) return Promise.resolve();
		return new Promise((resolve) => {
			let timer: ReturnType<typeof setTimeout>;
			const finish = (): void => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", finish);
				resolve();
			};
			timer = setTimeout(finish, ms);
			signal?.addEventListener("abort", finish, { once: true });
		});
	}

	private remaining(): number {
		return this.limits.bound * 1000 - (performance.now() - this.started);
	}

	private expired(): boolean {
		return this.limits.bound !== Infinity && this.remaining() <= 0;
	}

	private checkStop(): void {
		if (this.stopped()) {
			this.cancel.abort();
			return;
		}
		this.stopTimer = setTimeout(() => this.checkStop(),
			Math.min(this.pollMs, this.remaining(), 0x7fffffff));
	}
}
