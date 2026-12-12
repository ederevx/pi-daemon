/**
 * pi-daemon — one ingestion path for every answer carrying mail.
 *
 * Log each envelope, arm the acknowledgement obligation, and — when the
 * tool result is not itself the presentation — steer one message that
 * starts the acknowledgement turn. The receive cursor advances only when
 * every envelope of the page was durably recorded.
 */

import { CommsAckProtocol } from "./ack-protocol.ts";
import { CommsAnswer } from "./answer.ts";
import type { CommsAcknowledgements } from "./acknowledgements.ts";
import { CommsBranchLog } from "./branch-log.ts";
import type { CommsMessageLog } from "./message-log.ts";
import type { CommsNotices } from "./notices.ts";
import type { CommsProgressFeed } from "./progress-feed.ts";
import { CommsProgressProtocol } from "./progress-protocol.ts";
import type { CommsEnvelope } from "./protocol.ts";

/** One ingest result: what was newly presented, and whether the page's
 *  receive cursor may advance. */
export interface IngestReport {
	/** Message ids presented to the model now, in page order. */
	presented: string[];
	/** The page's cursor sequence, when every envelope was recorded. */
	cursor?: number;
}

/** The session context ingestion reads the branch through; the live
 *  session's context is attached at session start. */
export interface IngestContext {
	sessionManager?: {
		getBranch?: () => Array<Record<string, unknown>>;
		getEntries?: () => Array<Record<string, unknown>>;
	};
}

export class CommsIngest {
	private ctx: IngestContext | undefined;
	/** Message ids this runtime already presented to the model. */
	private presented = new Set<string>();
	/** Set when the pending-ledger append failed: no cursor advance until
	 *  it clears, so unacknowledged mail is never skipped. */
	private faultLatch = false;

	constructor(
		private readonly log: CommsMessageLog,
		private readonly acks: CommsAcknowledgements,
		private readonly notices: CommsNotices,
		private readonly progress: Pick<CommsProgressFeed, "publish">,
	) {}

	/** Attach the branch, restore what the model already saw, and steer
	 *  mail the branch owes but never showed. */
	attach(ctx?: IngestContext): void {
		this.ctx = ctx;
		this.presented = new Set(this.acks.presentedIds());
		this.steerOutstanding();
	}

	/** One shared path for every answer carrying mail. */
	async ingest(
		answer: unknown,
		options: { steer: boolean; node?: string },
	): Promise<IngestReport> {
		const envelopes = CommsAnswer.envelopes(answer);
		const report: IngestReport = { presented: [] };
		let recorded = true;
		for (const envelope of envelopes as CommsEnvelope[]) {
			const appended = this.log.appendEnvelope(envelope, this.ctx as never);
			const id = envelope.messageId;
			if (!appended) recorded = false;
			if (CommsAckProtocol.matches(envelope)) {
				// A protocol acknowledgement is bookkeeping: recorded,
				// service-acknowledged, but no reply and no gate. A failed
				// recording repeats; a repeated service acknowledgement is
				// `alreadyAcknowledged`, so the retry is side-effect free.
				this.presented.add(id);
				if (appended) await this.acks.protocolAck(envelope);
				continue;
			}
			const progress = CommsProgressProtocol.read(envelope);
			if (progress) {
				// A progress line belongs to the wait watching that peer:
				// recorded, never an obligation, never a steer, and — since
				// nobody may have been waiting — never repeated. A retried
				// page repeats the line only if it was never presented.
				if (this.presented.has(id)) continue;
				this.presented.add(id);
				this.progress.publish(
					CommsProgressProtocol.notice(envelope, progress));
				continue;
			}
			if (!appended) continue;
			if (!this.acks.markPending(envelope)) this.faultLatch = true;
			if (this.presented.has(id)) continue;
			report.presented.push(id);
			if (options.steer) this.notices.steer(envelope);
			this.presented.add(id);
			this.acks.markPresented(id);
		}
		const cursor = CommsAnswer.cursor(answer);
		if (cursor !== null && recorded && !this.faultLatch) {
			report.cursor = cursor;
		}
		return report;
	}

	/** The unacknowledged-mail fault latch, for the tool gate's report. */
	latched(): boolean {
		return this.faultLatch;
	}

	clearLatch(): void {
		this.faultLatch = false;
	}

	/** Mail the branch owes an acknowledgement for but never showed —
	 *  a crash between the receive record and the presentation — is
	 *  steered now, at attach, before the tools can answer anything. */
	private steerOutstanding(): void {
		for (const record of this.acks.pending()) {
			const id = record.messageId;
			if (this.presented.has(id)) continue;
			const payload = CommsBranchLog.of(this.ctx).received()
				.find((entry) => entry.messageId === id)?.payload;
			const envelope: CommsEnvelope = {
				messageId: id,
				from: record.from,
				to: {
					agentId: record.toAgentId,
					nodeId: record.toNodeId || undefined,
				},
				sequence: record.sequence,
				kind: record.kind || "message",
				payload,
			};
			this.notices.steer(envelope);
			this.presented.add(id);
			this.acks.markPresented(id);
		}
	}
}
