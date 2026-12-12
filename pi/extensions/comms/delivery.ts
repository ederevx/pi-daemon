/**
 * pi-daemon — background agent-comms reception.
 *
 * One long-running loop of ordinary CLI waits holds the session's
 * mailbox so mail arrives while the agent works. The receiver owns the
 * loop, the mailbox lease owns the foreground turn, the cursors own the
 * read positions, the notices own what is steered, and ingestion owns the
 * one path from an answer to the branch and the acknowledgement ledger;
 * this class wires them for the caller.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { CommsAcknowledgements } from "./acknowledgements.ts";
import type { BranchContext } from "./branch.ts";
import type { CommsCli } from "./client.ts";
import { CommsCursors } from "./cursors.ts";
import { CommsIngest, type IngestReport } from "./ingest.ts";
import { CommsMailbox } from "./mailbox.ts";
import type { CommsMessageLog } from "./message-log.ts";
import { CommsNotices } from "./notices.ts";
import { CommsProgressFeed, type ProgressListener } from "./progress-feed.ts";
import { CommsReceiver, type DeliveryPolicy } from "./receiver.ts";

export { COMMS_CURSOR } from "./cursors.ts";
export type { CommsProgressNotice } from "./progress-protocol.ts";
export type { ProgressListener } from "./progress-feed.ts";
export { COMMS_DELIVERY } from "./notices.ts";
export type { DeliveryPolicy } from "./receiver.ts";
export type { IngestReport } from "./ingest.ts";

export class CommsDelivery {
	private readonly cursors: CommsCursors;
	private readonly ingestion: CommsIngest;
	private readonly mailbox: CommsMailbox;
	private readonly progress = new CommsProgressFeed();
	private readonly receiver: CommsReceiver;

	constructor(
		cli: CommsCli,
		log: CommsMessageLog,
		pi: ExtensionAPI,
		ledger: CommsAcknowledgements,
		policy: DeliveryPolicy,
	) {
		const notices = new CommsNotices(pi);
		this.cursors = new CommsCursors(cli, pi);
		this.ingestion = new CommsIngest(log, ledger, notices, this.progress);
		this.mailbox = new CommsMailbox();
		this.receiver = new CommsReceiver(
			cli, this.cursors, this.ingestion, this.mailbox, notices, policy);
	}

	/** The live session context delivery works through. */
	attach(ctx: unknown): void {
		this.cursors.restore(ctx as BranchContext);
		this.ingestion.attach(ctx as never);
	}

	/** Start the receiver for this session's identity. */
	start(): boolean {
		return this.receiver.start();
	}

	/** Whether the receiver holds this session's mailbox. */
	active(): boolean {
		return this.receiver.active();
	}

	/** Every progress line the receiver ingests, from now on. */
	subscribeProgress(listener: ProgressListener): () => void {
		return this.progress.subscribe(listener);
	}

	/** The receive cursor a foreground hold should continue from, when
	 *  none was named. */
	cursorHint(): number | undefined {
		return this.receiver.active() ? this.cursors.hint() : undefined;
	}

	/** The unacknowledged-mail fault latch, for the tool gate's report. */
	latched(): boolean {
		return this.ingestion.latched();
	}

	clearLatch(): void {
		this.ingestion.clearLatch();
	}

	/** Stop the receiver. */
	async stop(): Promise<void> {
		await this.receiver.stop();
	}

	/** Own the mailbox for one foreground hold. */
	acquireMailbox(signal?: AbortSignal): Promise<() => void> {
		return this.mailbox.acquire(this.receiver, signal);
	}

	/** One shared path for every answer carrying mail. */
	ingest(
		answer: unknown,
		options: { steer: boolean; node?: string },
	): Promise<IngestReport> {
		return this.ingestion.ingest(answer, options);
	}

	/** Record the receive cursor a foreground page read from. */
	acceptCursor(sequence: number, node?: string): void {
		this.cursors.accept(sequence, node);
	}
}
