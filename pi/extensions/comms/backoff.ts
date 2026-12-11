/**
 * pi-daemon — the receive loop's bounded backoff and one sleep handle.
 *
 * Retry backoff, the parked suspension and the stop all cut the same
 * sleep short through `wake`, so no stop waits for a full delay.
 */

import type { DeliveryPolicy } from "./receiver.ts";

export class CommsBackoff {
	private timer: ReturnType<typeof setTimeout> | undefined;
	private wakeup: (() => void) | null = null;
	private milliseconds = 0;

	constructor(
		private readonly policy: Pick<
			DeliveryPolicy,
			"retryInitialMs" | "retryMaxMs"
		>,
	) {}

	/** Repeated empty waits reset the delay. */
	reset(): void {
		this.milliseconds = 0;
	}

	/** Bounded backoff between failing holds, doubling from the policy's
	 *  initial step. */
	async retry(): Promise<void> {
		this.milliseconds = Math.min(
			this.milliseconds > 0
				? this.milliseconds * 2
				: this.policy.retryInitialMs,
			this.policy.retryMaxMs,
		);
		await this.sleep(this.milliseconds);
	}

	/** One sleep cut short by `wake`, or by nothing and resolved later
	 *  from the safe-point path. */
	async sleep(ms?: number): Promise<void> {
		await new Promise<void>((resolve) => {
			if (ms !== undefined) {
				this.timer = setTimeout(resolve, ms);
			}
			this.wakeup = resolve;
		});
		this.timer = undefined;
		this.wakeup = null;
	}

	wake(): void {
		if (this.timer !== undefined) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		const wakeup = this.wakeup;
		this.wakeup = null;
		wakeup?.();
	}
}
