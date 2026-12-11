/**
 * pi-daemon — the one foreground lease on the session's mailbox.
 *
 * A foreground hold queues behind any previous owner, parks the receiver at
 * its safe point, and hands back the idempotent release that stands the
 * receiver up again. A cancelled acquire never takes the turn: it leaves the
 * queue free and the receiver as it found it.
 */

export interface CommsMailboxHolder {
	/** Whether the receiver still holds the mailbox. */
	active(): boolean;
	/** Cut the hold and the sleep short, so the loop reaches its safe point. */
	interrupt(): void;
	resume(): void;
}

export class CommsMailbox {
	/** Set while a foreground hold owns the mailbox. */
	private parked = false;
	private safePoint: (() => void) | null = null;
	/** Every acquire awaits the previous owner's release, so one hold is
	 *  ever in the mailbox. */
	private queue: Promise<void> = Promise.resolve();

	/** Whether the loop should stand at its safe point now. */
	claimed(): boolean {
		return this.parked;
	}

	/** The loop stands with no hold: grant the waiting owner. */
	standAside(): void {
		this.safePoint?.();
		this.safePoint = null;
	}

	/** A stop leaves no park and no queue behind. */
	reset(): void {
		this.parked = false;
		this.standAside();
		this.queue = Promise.resolve();
	}

	async acquire(
		holder: CommsMailboxHolder,
		signal?: AbortSignal,
	): Promise<() => void> {
		const prev = this.queue;
		let release!: () => void;
		const mine = new Promise<void>((resolve) => { release = resolve; });
		// The turn passes through the queue in order: callers chain on the
		// whole predecessor line, so a cancelled caller standing down
		// without the turn cannot hand the mailbox to its successor.
		this.queue = prev.then(() => mine);
		const turn = await CommsMailbox.cancelled(prev, signal);
		if (turn || (signal?.aborted ?? false)) {
			release();
			throw CommsMailbox.abortError();
		}
		if (!holder.active()) return release;
		// Park the receiver and wait out its safe point — the loop stands
		// on this promise the next time it tops out without a hold. The
		// aborted child has not necessarily exited yet, so the wait is
		// unconditional: no caller acquires over a live hold.
		this.parked = true;
		holder.interrupt();
		const safe = new Promise<void>((resolve) => {
			this.safePoint = resolve;
		});
		const cancelled = await CommsMailbox.cancelled(safe, signal);
		if (cancelled || (signal?.aborted ?? false) || !holder.active()) {
			this.unpark(holder);
			release();
			throw CommsMailbox.abortError();
		}
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.unpark(holder);
			release();
		};
	}

	/** Stand the receiver up after a foreground hold released it. */
	private unpark(holder: CommsMailboxHolder): void {
		this.parked = false;
		this.safePoint = null;
		holder.resume();
	}

	/** A promise that resolves `true` when the signal aborts and `false`
	 *  when the settled promise wins the race, whose listener is then
	 *  removed. Checks `aborted` before registering. */
	private static async cancelled(
		settled: Promise<void>,
		signal?: AbortSignal,
	): Promise<boolean> {
		if (!signal) {
			await settled;
			return false;
		}
		return await CommsMailbox.aborted(signal, settled) || signal.aborted;
	}

	private static aborted(
		signal: AbortSignal,
		settled: Promise<unknown>,
	): Promise<boolean> {
		return new Promise<boolean>((resolve) => {
			if (signal.aborted) {
				resolve(true);
				return;
			}
			const onAbort = () => resolve(true);
			const onSettled = () => {
				signal.removeEventListener("abort", onAbort);
				resolve(false);
			};
			signal.addEventListener("abort", onAbort, { once: true });
			settled.then(onSettled, onSettled);
		});
	}

	private static abortError(): DOMException {
		return new DOMException("This operation was aborted", "AbortError");
	}
}
