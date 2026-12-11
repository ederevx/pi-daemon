/**
 * pi-daemon — one acknowledgement turn.
 *
 * Every id's reply goes first, best-effort and only reported, then the
 * service acknowledgement of the mailbox each id arrived in — one call per
 * mailbox, since a marker records only where the mail was kept. The reply
 * never holds an id back. A retry resumes where it stopped; a turn whose
 * branch was replaced under it settles nothing.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { CommsAckProtocol } from "./ack-protocol.ts";
import type { CommsAckLedger } from "./ack-ledger.ts";
import type { PendingRecord } from "./ack-state.ts";
import { CommsAnswer } from "./answer.ts";
import { CommsArgv } from "./argv.ts";
import type { CommsCli } from "./client.ts";
import { CommsExit } from "./exit.ts";
import type { CommsMessageLog } from "./message-log.ts";
import type { CommsEnvelope } from "./protocol.ts";

/** What one comms_ack call did, per id and overall. */
export interface AckReport {
	/** Ids whose reply and service acknowledgement both completed. */
	acknowledged: string[];
	/** Ids the service already had markers for; their reply, if not yet
	 *  sent, still ran here. */
	alreadyAcknowledged: string[];
	/** Ids settled locally because the mailbox no longer holds mail this
	 *  branch received there. */
	lapsed: string[];
	/** Ids the operator released; no service acknowledgement is claimed. */
	released: string[];
	/** Ids this session never received — replay first, never just ack. */
	unknown: string[];
	/** Ids the reply of which the branch could not credit; reported, they
	 *  never hold the id out of the service acknowledgement. */
	replyFailed: string[];
	/** Ids whose service markers did not record or complete durably; the
	 *  gate stays for these. */
	serviceAckFailed: string[];
}

/** One mailbox's share of an acknowledgement turn: the agent whose mail is
 *  kept there, the node it is kept on, and the ids that arrived in it. */
interface MailboxGroup {
	agent: string;
	node: string;
	records: Readonly<PendingRecord>[];
}

export class CommsAckTurn {
	constructor(
		private readonly cli: CommsCli,
		private readonly log: CommsMessageLog,
		private readonly ledger: CommsAckLedger,
	) {}

	/** One acknowledgement turn. The branch context is not read here: an
	 *  id's receipt proof is its own arm record. */
	async acknowledge(
		messageIds: string[],
		params: { node?: string },
		signal?: AbortSignal,
		_ctx?: ExtensionContext,
	): Promise<AckReport> {
		const turn = this.ledger.turn();
		const ids = messageIds.map(String);
		const report: AckReport = {
			acknowledged: [],
			alreadyAcknowledged: [],
			lapsed: [],
			released: [],
			unknown: [],
			replyFailed: [],
			serviceAckFailed: [],
		};
		const mailboxes = new Map<string, MailboxGroup>();
		for (const id of ids) {
			if (this.ledger.stale(turn)) break;
			const record = this.ledger.get(id);
			if (!record) {
				report.unknown.push(id);
				continue;
			}
			if (record.settlement === "released") {
				// An operator already settled it: no reply, no service call.
				report.released.push(id);
				continue;
			}
			if (!await this.answer(record, report, signal, turn)) break;
			// A marker records only where the mail was kept: the agent it was
			// addressed to on the node it arrived at. One call per mailbox,
			// never one per caller.
			const agent = record.toAgentId;
			const node = params.node ?? record.toNodeId;
			const key = `${agent}\u0000${node}`;
			const group = mailboxes.get(key) ?? { agent, node, records: [] };
			group.records.push(record);
			mailboxes.set(key, group);
		}
		for (const group of mailboxes.values()) {
			if (this.ledger.stale(turn)) break;
			await this.settle(
				group.records, group.node, group.agent, report, signal, turn,
			);
		}
		if (this.ledger.stale(turn)) {
			// The branch this turn started on is gone: whatever it had not
			// settled yet stays owed to the branch that holds it now. An id
			// the operator released meanwhile names no failure: the release
			// already settled it, so the report says so.
			for (const id of ids) {
				if (CommsAckTurn.reported(report, id)) continue;
				if (this.ledger.get(id)?.settlement === "released") {
					report.released.push(id);
				} else {
					report.serviceAckFailed.push(id);
				}
			}
		}
		return report;
	}

	/** The protocol acknowledgement of an arriving reply: bookkeeping
	 *  only — service-acknowledged, never answered, never gated. */
	async protocolAck(envelope: CommsEnvelope): Promise<void> {
		await this.cli.run(
			"ack",
			CommsArgv.ack({ messageIds: [envelope.messageId] }),
		);
	}

	/** Answer one delivered id's sender, once. The reply only goes out on a
	 *  durably armed obligation: the persist retries here, since nothing
	 *  else redelivers mail the branch already holds, and a still nondurable
	 *  record cannot give the reply its request id. A reply that cannot be
	 *  delivered is reported; it never holds the id out of the settlement.
	 *  False means the branch changed under the turn, which then stops
	 *  without writing anything into the mapping that replaced it. */
	private async answer(
		record: Readonly<PendingRecord>,
		report: AckReport,
		signal: AbortSignal | undefined,
		turn: number,
	): Promise<boolean> {
		const durable = this.ledger.ensureDurable(record.messageId);
		const replied = record.replySent
			|| (durable && await this.sendReply(record, signal, turn));
		if (this.ledger.stale(turn)) return false;
		if (replied) {
			// The reply's traffic entry repairs itself from the record: a
			// progress append that survived without its log entry is
			// rewritten, so the branch never claims a reply it cannot show.
			if (!this.logReply(record, "accepted")) {
				report.replyFailed.push(record.messageId);
			}
		} else {
			report.replyFailed.push(record.messageId);
		}
		return true;
	}

	/** The service acknowledgement of one mailbox's records: a recorded
	 *  marker settles the id, and an id that mailbox no longer holds settles
	 *  as lapsed when this branch proves it received it there. Anything else
	 *  stays owed. */
	private async settle(
		records: Readonly<PendingRecord>[],
		mailbox: string,
		mailboxAgent: string,
		report: AckReport,
		signal: AbortSignal | undefined,
		turn: number,
	): Promise<void> {
		const ids = records.map((record) => record.messageId);
		const outcome = await this.cli.run(
			"ack",
			CommsArgv.ack({ messageIds: ids, node: mailbox || undefined }),
			{ signal },
			mailboxAgent,
		);
		const answer = outcome.answer as
			| { acknowledged?: unknown; alreadyAcknowledged?: unknown;
				unknown?: unknown }
			| undefined;
		if (outcome.exitCode !== CommsExit.OK || !answer) {
			// The reply may have gone out, but the service markers did not
			// record. The gate stays for these ids and the next call retries
			// the ack. An id the operator released meanwhile is not a service
			// failure: its obligation was already settled elsewhere.
			for (const record of records) {
				if (this.ledger.settledElsewhere(record.messageId, turn)) continue;
				report.serviceAckFailed.push(record.messageId);
			}
			return;
		}
		const settled = CommsAckTurn.strings(answer.acknowledged)
			.concat(CommsAckTurn.strings(answer.alreadyAcknowledged));
		const unsettled = CommsAckTurn.strings(answer.unknown);
		for (const record of records) {
			const id = record.messageId;
			if (settled.includes(id)) {
				if (this.ledger.complete(id, "service", turn)) {
					report.acknowledged.push(id);
				} else if (!this.ledger.settledElsewhere(id, turn)) {
					// The gate stays: the durable completion is its opening,
					// and the next comms_ack retries it.
					report.serviceAckFailed.push(id);
				}
			} else if (unsettled.includes(id)
				&& this.ledger.lapsed(id, mailbox, mailboxAgent)) {
				// The mailbox holds no record of mail this branch received
				// there; the reply already answered its sender.
				if (this.ledger.complete(id, "lapsed", turn)) {
					report.lapsed.push(id);
				} else if (!this.ledger.settledElsewhere(id, turn)) {
					report.serviceAckFailed.push(id);
				}
			} else {
				if (!this.ledger.settledElsewhere(id, turn)) {
					report.serviceAckFailed.push(id);
				}
			}
		}
	}

	/** Send the reply once; the persisted request id makes the retry
	 *  reclaim the same send receipt instead of duplicating the mail.
	 *  The traffic entry is durable before the progress that names the
	 *  reply sent: progress beside its log entry, never ahead of it. */
	private async sendReply(
		record: Readonly<PendingRecord>,
		signal: AbortSignal | undefined,
		turn: number,
	): Promise<boolean> {
		const outcome = await this.cli.run(
			"send",
			CommsArgv.send({
				to: record.from.agentId,
				node: record.from.nodeId || undefined,
				kind: CommsAckProtocol.KIND,
				requestId: record.replyRequestId,
				payload: CommsAckProtocol.reply(record.messageId),
			}),
			{ signal },
			// The reply answers as the mailbox that received the mail: the
			// turn acts as that agent throughout, not as whatever identity
			// the session resolves now.
			record.toAgentId || undefined,
		);
		// A send that outlived its branch records nothing: the request id it
		// carried is already durable, so a retry on the original branch
		// reclaims this same send instead of duplicating the mail.
		if (this.ledger.stale(turn)) return false;
		const status = CommsAnswer.sendStatus(outcome.answer);
		if (outcome.exitCode !== CommsExit.OK || !status) return false;
		if (!this.logReply(record, status)) {
			// The branch refused the traffic entry: the reply claims
			// nothing, and its request id retries the send whole.
			return false;
		}
		return this.ledger.recordReply(record.messageId);
	}

	/** The reply's traffic entry, from the record alone: a progress append
	 *  that survived without it is rewritten, so the branch never claims a
	 *  reply it cannot show. */
	private logReply(record: Readonly<PendingRecord>, status: string): boolean {
		return this.log.sent({
			to: { agentId: record.from.agentId, nodeId: record.from.nodeId },
			kind: CommsAckProtocol.KIND,
			requestId: record.replyRequestId,
			payload: CommsAckProtocol.reply(record.messageId),
			status,
		});
	}

	private static reported(report: AckReport, id: string): boolean {
		return report.acknowledged.includes(id) || report.lapsed.includes(id)
			|| report.released.includes(id) || report.unknown.includes(id)
			|| report.serviceAckFailed.includes(id);
	}

	private static strings(value: unknown): string[] {
		return Array.isArray(value)
			? value.filter((item): item is string => typeof item === "string")
			: [];
	}
}
