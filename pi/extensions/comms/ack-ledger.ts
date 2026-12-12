/**
 * pi-daemon — the ledger of outstanding agent-comms acknowledgements.
 *
 * The only owner of the pending records and of the branch generation. A
 * turn reads it; a reload or a session switch re-attaches it, and a turn
 * that started on the previous branch settles nothing and writes nothing.
 * A released record stays released: no later turn replaces it with a
 * service or lapsed completion.
 */

import { randomUUID } from "node:crypto";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import { CommsAckProtocol } from "./ack-protocol.ts";
import { CommsProgressProtocol } from "./progress-protocol.ts";
import {
	COMMS_ACK_STATE,
	CommsAckState,
	type PendingRecord,
} from "./ack-state.ts";
import { CommsBranchLog } from "./branch-log.ts";
import { CommsBranch } from "./branch.ts";
import type { CommsEnvelope } from "./protocol.ts";

/** What one `/comms-release` did, per id and for the branch itself. */
export interface ReleaseReport {
	released: Array<{
		messageId: string;
		replySent: boolean;
		durable: boolean;
	}>;
	/** The branch could not be read, so no obligation could be named. */
	unreadable: boolean;
}

export class CommsAckLedger {
	private readonly records = new Map<string, PendingRecord>();
	/** Bumped by every `attach`: an acknowledgement turn that started on an
	 *  earlier mapping may not settle anything in this one. */
	private generation = 0;
	/** Set by an `attach` that could not read the branch: the gate fails
	 *  closed until an operator releases it or a later attach succeeds. */
	private branchUnreadable = false;

	constructor(private readonly pi: ExtensionAPI) {}

	/** Rebuild the pending set from the session's current branch, so a
	 *  reload or a session switch keeps every obligation — including
	 *  completed ones, so a repeated envelope cannot arm a fresh reply —
	 *  and so a different branch starts from its own record alone. An
	 *  unreadable branch leaves the gate closed until it can be read. */
	attach(ctx?: ExtensionContext): void {
		this.generation += 1;
		const entries = CommsBranch.readable(ctx);
		this.records.clear();
		if (!entries) {
			// The branch could not be read: an obligation it holds cannot
			// be named, but the gate must not open as if none existed.
			this.branchUnreadable = true;
			return;
		}
		this.branchUnreadable = false;
		for (const data of CommsBranch.data(entries, COMMS_ACK_STATE)) {
			const record = CommsAckState.decode(data);
			if (!record) continue;
			this.records.set(record.messageId, record);
		}
		this.reconcile(entries);
	}

	/** The message id's record, when the ledger still holds it. */
	get(id: string): Readonly<PendingRecord> | undefined {
		return this.records.get(id);
	}

	/** The branch generation a turn started on. */
	turn(): number {
		return this.generation;
	}

	/** Whether the branch this turn started on was replaced under it. */
	stale(turn: number): boolean {
		return turn !== this.generation;
	}

	/** Whether the branch could not be read at the last attach. */
	unreadable(): boolean {
		return this.branchUnreadable;
	}

	/** Arm the obligation for one newly delivered envelope; returns
	 *  whether the durable record succeeded. A repeated delivery is a
	 *  no-op that retries a known nondurable record's persist first, and
	 *  a released id is never armed again. */
	markPending(
		envelope: CommsEnvelope,
		replyRequestId?: string,
		replySent = false,
	): boolean {
		if (!envelope || typeof envelope.messageId !== "string" || !envelope.messageId) {
			return false;
		}
		const known = this.records.get(envelope.messageId);
		if (known) {
			// A released id is never re-armed by a redelivery: its own
			// snapshot is written only by a deliberate release.
			if (known.settlement === "released") {
				return known.releaseDurable === true;
			}
			if (!known.durable) known.durable = this.persist(known);
			return known.durable;
		}
		const record: PendingRecord = {
			messageId: envelope.messageId,
			toAgentId: envelope.to?.agentId ?? "",
			toNodeId: envelope.to?.nodeId ?? "",
			from: envelope.from ?? { agentId: "" },
			kind: envelope.kind,
			sequence: envelope.sequence,
			replyRequestId: replyRequestId || randomUUID(),
			replySent,
			durable: false,
		};
		record.durable = this.persist(record);
		this.records.set(record.messageId, record);
		return record.durable;
	}

	/** Durable presentation: the model has seen the message, so a
	 *  reload must not steer it again. The model reading the mail is a
	 *  claim only when its append is durable. */
	markPresented(messageId: string): void {
		const record = this.records.get(messageId);
		if (!record || record.presented) return;
		record.presented = true;
		// A volatile release stays volatile until the operator releases it
		// again: presentation never turns one into a durable snapshot.
		if (record.settlement !== "released" || record.releaseDurable) {
			this.persist(record);
		}
	}

	/** The message ids the ledger treats as shown to the model: marked
	 *  presented, or acknowledged — an acknowledged obligation was
	 *  necessarily seen to be answered. */
	presentedIds(): Set<string> {
		const shown = new Set<string>();
		for (const record of this.records.values()) {
			if (record.presented || record.acknowledged) {
				shown.add(record.messageId);
			}
		}
		return shown;
	}

	/** Every obligation not yet fully carried out; a release settles one
	 *  for the gate's purposes without claiming a service acknowledgement. */
	pending(): PendingRecord[] {
		return [...this.records.values()].filter((record) =>
			!record.acknowledged && record.settlement !== "released");
	}

	/** Whether anything is owed — the gate's whole question. */
	owing(): boolean {
		return this.pending().length > 0;
	}

	/** The operator's override: settle every id the gate still holds as
	 *  released — including one whose earlier release the branch refused,
	 *  which is retried here — and open the gate. No reply is sent and no
	 *  service acknowledgement is claimed. A refused append still opens
	 *  the live gate and is reported as not durable, so the operator knows
	 *  the id can re-arm from the branch. */
	release(): ReleaseReport {
		// An acknowledgement turn still in flight must not write over a
		// release, so its mapping is replaced before any record changes.
		this.generation += 1;
		const report: ReleaseReport = {
			released: [],
			unreadable: this.branchUnreadable,
		};
		this.branchUnreadable = false;
		for (const record of this.records.values()) {
			if (record.acknowledged
				|| (record.settlement === "released" && record.releaseDurable)) {
				continue;
			}
			const durable = this.persist({
				...record,
				acknowledged: false,
				settlement: "released",
			});
			record.acknowledged = false;
			record.settlement = "released";
			record.releaseDurable = durable;
			if (durable) record.durable = true;
			report.released.push({
				messageId: record.messageId,
				replySent: record.replySent === true,
				durable,
			});
		}
		return report;
	}

	/** Retry a lost arm append; true once the arm is durable. */
	ensureDurable(id: string): boolean {
		const record = this.records.get(id);
		if (!record) return false;
		if (!record.durable) record.durable = this.persist(record);
		return record.durable;
	}

	/** Credit the reply; a refused append credits nothing. */
	recordReply(id: string): boolean {
		const record = this.records.get(id);
		if (!record) return false;
		record.replySent = true;
		if (this.persist(record)) return true;
		record.replySent = false;
		return false;
	}

	/** Settle one id, naming what settled it: the durable completion is
	 *  the gate's opening. The completed snapshot is appended before the
	 *  live record is marked, so a failed append leaves the obligation owed
	 *  and reported. */
	complete(
		id: string,
		settlement: "service" | "lapsed",
		turn: number,
	): boolean {
		// The branch this turn started on may be gone: an attach rebuilt the
		// map, and a record that shares this id belongs to a branch that
		// never saw this turn's mail. Settling it here would claim an
		// obligation as carried out that was never asked.
		if (turn !== this.generation) return false;
		const record = this.records.get(id);
		// An operator's release is final: no later acknowledgement turn may
		// replace it with a service or lapsed completion.
		if (!record || record.settlement === "released") return false;
		if (!this.persist({ ...record, acknowledged: true, settlement })) {
			return false;
		}
		record.acknowledged = true;
		record.settlement = settlement;
		record.durable = true;
		return true;
	}

	/** Whether a completion this turn could not record is settled somewhere
	 *  else rather than a failed service acknowledgement: the branch moved on
	 *  under the turn, or the operator released the ids it names. */
	settledElsewhere(id: string, turn: number): boolean {
		if (this.stale(turn)) return true;
		const record = this.records.get(id);
		return !record || record.settlement === "released";
	}

	/** Whether an id the ledger holds is proven delivered to the mailbox
	 *  whose service no longer recognizes it: the arm record itself names
	 *  that mailbox as the one the envelope arrived in, and the call ran as
	 *  that mailbox's own agent. */
	lapsed(id: string, mailbox: string, mailboxAgent: string): boolean {
		const record = this.records.get(id);
		return !!record
			&& !!record.toAgentId
			&& mailboxAgent === record.toAgentId
			&& mailbox === record.toNodeId;
	}

	/** Close the gap between the traffic log and the acknowledgement
	 *  records: an envelope the branch recorded but whose pending append
	 *  was lost is re-armed — reusing the reply request id a recorded
	 *  reply entry carried, so no acknowledgement mail is duplicated —
	 *  while protocol acknowledgements stay outside the gate. */
	private reconcile(entries: Array<Record<string, unknown>>): void {
		const branch = new CommsBranchLog(entries);
		for (const data of branch.received()) {
			const envelope = data as unknown as CommsEnvelope;
			if (typeof envelope.messageId !== "string" || !envelope.messageId) {
				continue;
			}
			if (CommsAckProtocol.matches(envelope)
				|| CommsProgressProtocol.read(envelope) !== undefined
				|| this.records.has(envelope.messageId)) {
				continue;
			}
			const replyRequestId = branch.replyRequestIdFor(envelope.messageId);
			this.markPending(envelope, replyRequestId, !!replyRequestId);
		}
	}

	/** One durable progress append; a failure keeps the in-memory state
	 *  and the gate open, never the obligation lost. */
	private persist(record: PendingRecord): boolean {
		try {
			this.pi.appendEntry(COMMS_ACK_STATE, CommsAckState.encode(record));
			return true;
		} catch {
			return false;
		}
	}
}
