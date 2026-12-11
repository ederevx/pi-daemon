/**
 * pi-daemon — the mandatory agent-comms acknowledgement.
 *
 * Every delivered application envelope carries an obligation: the
 * receiving agent answers its sender with one fixed, correlated
 * acknowledgement message, and the service acknowledgement is recorded
 * beside it. The reply is best-effort: it is attempted with the
 * persisted request id so a lost reply never duplicates mail, and a
 * reply that cannot be delivered is reported but never holds the
 * obligation — the gate opens once the service acknowledgement of each
 * delivered id is recorded. A delivered id the mailbox no longer holds
 * settles as lapsed instead, for the branch whose own arm record shows
 * the envelope arrived in that same mailbox: the gate never opens for an
 * id this session cannot show it received. An operator's `/comms-release`
 * settles every remaining id as released, which opens the gate without
 * claiming a service acknowledgement. Until then, one `tool_call` gate
 * blocks every tool except `comms_ack` and `comms_replay` — the call the
 * ack's own report names for an id this session never received —
 * `pre_daemon`, and any tool another extension declares as its own
 * prerequisite's escape (see guards/tool-gate-escapes.ts) — the
 * fail-closed shape pi-consult's implementation gate uses. The reply's
 * request id is generated and persisted before the send, so a lost reply
 * never produces a duplicate acknowledgement message; the resend reclaims
 * the same send receipt — and since the reply holds nothing, a later
 * comms_ack may retry it at any time.
 *
 * The ledger owns the pending records and the branch generation, the gate
 * owns the tool-call decision, and one turn owns the reply and settlement;
 * this class composes them for the caller.
 */

import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import { CommsAckGate } from "./ack-gate.ts";
import { CommsAckLedger, type ReleaseReport } from "./ack-ledger.ts";
import type { PendingRecord } from "./ack-state.ts";
import { CommsAckTurn, type AckReport } from "./ack-turn.ts";
import type { CommsCli } from "./client.ts";
import type { CommsMessageLog } from "./message-log.ts";
import type { CommsEnvelope } from "./protocol.ts";

export { COMMS_ACK_STATE } from "./ack-state.ts";
export type { AckReport } from "./ack-turn.ts";
export type { ReleaseReport } from "./ack-ledger.ts";
export type { PendingRecord } from "./ack-state.ts";

export class CommsAcknowledgements {
	private readonly ledger: CommsAckLedger;
	private readonly gate: CommsAckGate;
	private readonly turn: CommsAckTurn;

	constructor(
		cli: CommsCli,
		log: CommsMessageLog,
		pi: ExtensionAPI,
	) {
		this.ledger = new CommsAckLedger(pi);
		this.gate = new CommsAckGate(this.ledger, pi);
		this.turn = new CommsAckTurn(cli, log, this.ledger);
	}

	/** Rebuild the pending set from the session's current branch. */
	attach(ctx?: ExtensionContext): void {
		this.ledger.attach(ctx);
	}

	/** Arm the obligation for one newly delivered envelope. */
	markPending(
		envelope: CommsEnvelope,
		replyRequestId?: string,
		replySent = false,
	): boolean {
		return this.ledger.markPending(envelope, replyRequestId, replySent);
	}

	/** Durable presentation: a reload must not steer the message again. */
	markPresented(messageId: string): void {
		this.ledger.markPresented(messageId);
	}

	/** The message ids the ledger treats as shown to the model. */
	presentedIds(): Set<string> {
		return this.ledger.presentedIds();
	}

	/** Every obligation not yet fully carried out. */
	pending(): PendingRecord[] {
		return this.ledger.pending();
	}

	/** Whether anything is owed — the gate's whole question. */
	owing(): boolean {
		return this.ledger.owing();
	}

	/** The operator's override. */
	release(): ReleaseReport {
		return this.ledger.release();
	}

	/** Register the tool-call gate. */
	register(pi: ExtensionAPI): void {
		this.gate.register(pi);
	}

	/** One acknowledgement turn. */
	acknowledge(
		messageIds: string[],
		params: { node?: string },
		signal?: AbortSignal,
		ctx?: ExtensionContext,
	): Promise<AckReport> {
		return this.turn.acknowledge(messageIds, params, signal, ctx);
	}

	/** The protocol acknowledgement of an arriving reply. */
	protocolAck(envelope: CommsEnvelope): Promise<void> {
		return this.turn.protocolAck(envelope);
	}
}
