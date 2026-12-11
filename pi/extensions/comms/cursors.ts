/**
 * pi-daemon — the receive cursor per mailbox.
 *
 * One cursor names what a branch already read from a mailbox; an advance
 * is appended once and the latest record stands on restore. A deliberate
 * restart to an older sequence is written at once and re-tracked from
 * there, so the next advance is rewritten from scratch.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { CommsBranch, type BranchContext } from "./branch.ts";
import type { CommsCli } from "./client.ts";

export const COMMS_CURSOR = "pi-agent-comms-cursor";

export class CommsCursors {
	private positions = new Map<string, number>();
	/** The cursor sequence already durable per mailbox key. */
	private durable = new Map<string, number>();

	constructor(
		private readonly cli: CommsCli,
		private readonly pi: ExtensionAPI,
	) {}

	/** Rebuild both maps from the active branch's own entries, so a reload
	 *  or a tree switch resumes where that branch left off. */
	restore(ctx?: BranchContext): void {
		const entries = CommsBranch.readable(ctx);
		const cursors = new Map<string, number>();
		const persisted = new Map<string, number>();
		for (const data of CommsBranch.data(entries, COMMS_CURSOR)) {
			const mailbox = typeof data.mailbox === "string" ? data.mailbox : "";
			const sequence = data.sequence;
			if (mailbox && typeof sequence === "number") {
				cursors.set(mailbox, sequence);
				persisted.set(mailbox, sequence);
			}
		}
		this.positions = cursors;
		this.durable = persisted;
	}

	/** The local mailbox's key. */
	localKey(): string {
		return `@${this.cli.identity()}`;
	}

	/** The cursor position one mailbox holds. */
	at(key: string): number | undefined {
		return this.positions.get(key);
	}

	/** The position a foreground hold should continue from. */
	hint(): number | undefined {
		return this.cli.identity() ? this.at(this.localKey()) : undefined;
	}

	/** Record the cursor a foreground page read from. */
	accept(sequence: number, node?: string): void {
		this.advance(this.key(node), sequence);
	}

	/** The receive cursor is durable per mailbox: one append per advance.
	 *  An advance whose append is refused keeps the in-memory value only,
	 *  and the equal advance retries it because the durable position
	 *  lagged. */
	advance(key: string, sequence: number): void {
		const durable = this.durable.get(key);
		if (durable !== undefined && durable >= sequence) return;
		this.positions.set(key, sequence);
		try {
			this.pi.appendEntry(COMMS_CURSOR, { mailbox: key, sequence });
			this.durable.set(key, sequence);
		} catch {
			// The in-memory cursor still advances; the next advance — the
			// same value included — rewrites the durable record.
		}
	}

	/** A deliberate restart to a lower place: durable only once re-advanced. */
	rewind(key: string, sequence: number): void {
		this.positions.set(key, sequence);
		this.durable.delete(key);
		try {
			this.pi.appendEntry(COMMS_CURSOR, { mailbox: key, sequence });
		} catch {
			// The in-memory cursor still guides the next hold; the restart
			// entry is rewritten by a later advance.
		}
	}

	private key(node?: string): string {
		const identity = this.cli.identity();
		return node && identity ? `${node}/@${identity}` : this.localKey();
	}
}
