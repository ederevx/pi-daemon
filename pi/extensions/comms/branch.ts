/**
 * pi-daemon — one read of the session branch.
 *
 * The branch holds the live conversation's custom entries: the traffic
 * log, the acknowledgement records and the receive cursors. This owner
 * only reads it; a caller that needs to tolerate an unreadable host asks
 * for the readable view.
 */

export type BranchEntry = Record<string, unknown>;

export interface BranchContext {
	sessionManager?: { getBranch?: () => unknown };
}

export class CommsBranch {
	/** The active branch's entries; a host that throws, throws. */
	static entries(ctx?: BranchContext): BranchEntry[] | undefined {
		const entries = ctx?.sessionManager?.getBranch?.();
		return Array.isArray(entries) ? entries : undefined;
	}

	/** The same, none when the branch cannot be read at all. */
	static readable(ctx?: BranchContext): BranchEntry[] | undefined {
		try {
			return CommsBranch.entries(ctx);
		} catch {
			return undefined;
		}
	}

	/** The data of every custom entry of one type, in branch order. */
	static data(
		entries: BranchEntry[] | undefined,
		type: string,
	): BranchEntry[] {
		return (entries ?? [])
			.filter((entry) => entry && entry.type === "custom"
				&& entry.customType === type)
			.map((entry) => (entry.data ?? {}) as BranchEntry);
	}
}
