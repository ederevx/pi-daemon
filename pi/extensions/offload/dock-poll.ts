/** pi-daemon — one poll chain for the dock: a request, its outcome, a
 *  repaint, then the next. The outcome lands while the chain still reads
 *  in flight, so a refresh queued by an action sees the same continuation
 *  it would have seen before the loop was split. */

export class DockPoll<T> {
	private static readonly EVERY_MS = 1000;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private stopped = false;
	private inFlight = false;

	constructor(
		private readonly request: () => Promise<T>,
		private readonly received: (value: T) => void,
		private readonly failed: (error: unknown) => void,
		private readonly repaint: () => void,
	) {}

	async run(): Promise<void> {
		// Exactly one chain, one in-flight request, ever.
		if (this.stopped || this.inFlight) return;
		this.inFlight = true;
		try {
			this.received(await this.request());
		} catch (error) {
			this.failed(error);
		} finally {
			this.inFlight = false;
		}
		this.repaint();
		if (!this.stopped) {
			this.timer = setTimeout(() => void this.run(), DockPoll.EVERY_MS);
		}
	}

	stop(): void {
		this.stopped = true;
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
	}
}
