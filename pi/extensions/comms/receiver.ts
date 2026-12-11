/**
 * pi-daemon — background agent-comms reception.
 *
 * One long-running loop of ordinary CLI waits holds the session's
 * mailbox so mail arrives while the agent works instead of sitting
 * unread behind it. Every envelope flows through one ingestion path, the
 * receive cursor advances only once the page's envelopes are durably
 * recorded, and a foreground `comms_wait` parks the receiver before its
 * own hold, so the two never race one mailbox.
 */

import { CommsArgv } from "./argv.ts";
import { CommsBackoff } from "./backoff.ts";
import type { CommsCli, CommsOutcome } from "./client.ts";
import type { CommsCursors } from "./cursors.ts";
import { CommsExit } from "./exit.ts";
import type { CommsIngest } from "./ingest.ts";
import type { CommsMailbox, CommsMailboxHolder } from "./mailbox.ts";
import type { CommsNotices } from "./notices.ts";

/** Tuning the receiver reads from the comms policy. */
export interface DeliveryPolicy {
	/** The hold the background relay asks for; the service caps it. */
	holdMs: number;
	retryInitialMs: number;
	retryMaxMs: number;
}

export class CommsReceiver implements CommsMailboxHolder {
	/** The loop's identity token; late outcomes of a stopped loop are
	 *  discarded the moment their await returns. */
	private generation = 0;
	private running = false;
	private task: Promise<void> | null = null;
	private controller: AbortController | null = null;
	/** Set once the loop stopped on a permanent failure and said so. */
	private stopShown = false;
	private gapShown = false;
	private readonly backoff: CommsBackoff;

	constructor(
		private readonly cli: CommsCli,
		private readonly cursors: CommsCursors,
		private readonly ingest: CommsIngest,
		private readonly mailbox: CommsMailbox,
		private readonly notices: CommsNotices,
		private readonly policy: DeliveryPolicy,
	) {
		this.backoff = new CommsBackoff(policy);
	}

	/** Whether the receiver holds this session's mailbox. */
	active(): boolean {
		return this.running;
	}

	/** Cut the hold and the sleep short, so the loop reaches its safe point. */
	interrupt(): void {
		this.controller?.abort();
		this.backoff.wake();
	}

	resume(): void {
		this.backoff.wake();
	}

	/** Start the receiver for this session's identity; a session the
	 *  launch could not name has no mailbox to hold, so nothing runs. A
	 *  receiver stopped on a permanent failure stays stopped. */
	start(): boolean {
		if (this.running) return true;
		if (this.stopShown) return false;
		if (!this.cli.identity()) return false;
		this.running = true;
		this.backoff.reset();
		this.gapShown = false;
		const generation = ++this.generation;
		this.task = this.loop(generation);
		return true;
	}

	/** Stop the receiver: abort the hold, cancel the retry timer, and
	 *  wait for the loop to reach its next safe point. */
	async stop(): Promise<void> {
		this.running = false;
		++this.generation;
		this.mailbox.reset();
		this.backoff.wake();
		if (this.controller) this.controller.abort();
		await this.task;
		this.task = null;
		this.controller = null;
	}

	private async loop(generation: number): Promise<void> {
		while (this.running && generation === this.generation) {
			// The safe point a foreground owner waits for: no hold active.
			if (this.mailbox.claimed()) {
				this.mailbox.standAside();
				await this.backoff.sleep();
				continue;
			}
			const identity = this.cli.identity();
			if (!identity) return;
			const key = this.cursors.localKey();
			const after = this.cursors.at(key) ?? 0;
			const controller = new AbortController();
			this.controller = controller;
			let outcome: CommsOutcome | undefined;
			try {
				outcome = await this.cli.run(
					"wait",
					CommsArgv.wait({ after, timeoutMs: this.policy.holdMs }),
					{ signal: controller.signal },
				);
			} catch {
				// The runner failed before it produced an outcome: treat as
				// any other hold failure, through the backoff.
			}
			this.controller = null;
			if (generation !== this.generation) return;
			// A foreground owner has the mailbox: the safe point is next,
			// without any retry delay.
			if (this.mailbox.claimed()) continue;
			if (outcome && outcome.exitCode === CommsExit.OK) {
				this.backoff.reset();
				const report = await this.ingest.ingest(outcome.answer, {
					steer: true,
				});
				if (report.cursor !== undefined) {
					this.cursors.advance(key, report.cursor);
				}
				continue;
			}
			if (outcome?.exitCode === CommsExit.DECLINED &&
					(outcome.answer as { status?: string } | undefined)
						?.status === "cursor-expired") {
				await this.restartFromOldest(outcome);
				continue;
			}
			if (outcome?.exitCode === CommsExit.TIMED_OUT) {
				this.backoff.reset();
				continue;
			}
			// Permanent failures stop the receiver; the next comms tool
			// reports the reason instead of the loop repeating it.
			if (outcome && (outcome.missingBinary ||
					outcome.exitCode === CommsExit.USAGE ||
					outcome.exitCode === CommsExit.UNAUTHORIZED)) {
				this.reportStop(outcome);
				this.running = false;
				return;
			}
			// A killed child is the cancellation the parking or shutdown
			// itself initiated: the next hold stands without delay.
			if (outcome?.killed) {
				this.backoff.reset();
				continue;
			}
			// A runner exception, or a child that ended without an exit
			// code, is an unexpected failure: bounded backoff, no spin.
			await this.backoff.retry();
		}
		this.mailbox.standAside();
	}

	/** Cursor-expired: the mailbox lost the retained history this
	 *  session's cursor points into. Replay from the oldest surviving
	 *  sequence instead of silently skipping to the head, and say so
	 *  once per runtime. */
	private async restartFromOldest(outcome: CommsOutcome): Promise<void> {
		const oldest = (outcome.answer as
			{ oldestAvailableSequence?: unknown } | undefined)
			?.oldestAvailableSequence;
		if (typeof oldest === "number") {
			const key = this.cursors.localKey();
			this.cursors.rewind(key, Math.max(oldest - 1, 0));
			if (!this.gapShown) {
				this.gapShown = true;
				this.notices.gap(oldest);
			}
		}
		this.backoff.reset();
	}

	/** One report when the receiver stops for good: the reason, and what
	 *  to do about it. Never repeated. */
	private reportStop(outcome: CommsOutcome): void {
		if (this.stopShown) return;
		this.stopShown = true;
		this.notices.stopped(outcome);
	}
}
