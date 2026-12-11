/**
 * pi-daemon — the delegation receipt ledger.
 *
 * One responsibility: turn the session's active branch into what the
 * delegation gate needs — the last assessment that still counts, and a
 * compaction since it. Reading the branch means a resume, a reload or a
 * `/tree` move needs no stored state: an assessment taken on another
 * branch stops counting with the branch that took it.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { DelegationContract } from "./contract.ts";
import type { FreshReason } from "./replacement.ts";
import type { SizeReading } from "./task-measurement.ts";

/** One independently bounded piece of a task, as the model named it. */
export interface DelegationUnit {
	id: string;
	work: string;
	/** The agent id this unit launches under, once a split assigned one. */
	agentId?: string;
	/** The replacement this unit asked for, kept for reuse decisions. */
	fresh?: FreshReason;
	/** Why an independent audit must not learn from the session it replaces. */
	independenceReason?: string;
}

/** What one assessment recorded, on the branch that owns it. */
export interface DelegationReceipt {
	version: number;
	decision: "split" | "keep";
	units: DelegationUnit[];
	exemption?: string;
	reason: string;
	reading?: SizeReading;
}

/** What the branch says about delegation right now. */
export interface DelegationSnapshot {
	receipt?: DelegationReceipt;
	/** A compaction since the receipt: its measurement no longer holds. */
	compacted: boolean;
}

/** The structural subset of a session entry the delegation owners read. */
export interface BranchEntry {
	/** The entry's id and its parent, for call ancestry in the transcript. */
	id?: string;
	parentId?: string | null;
	type: string;
	customType?: string;
	data?: Record<string, unknown>;
	details?: Record<string, unknown>;
	message?: {
		role?: string;
		toolName?: string;
		toolCallId?: string;
		isError?: boolean;
		details?: unknown;
		content?: unknown;
	};
}

export class DelegationLedger {
	/** The newest assessment on the active branch, and any compaction after it. */
	snapshot(ctx: Pick<ExtensionContext, "sessionManager">): DelegationSnapshot {
		const branch = ctx.sessionManager.getBranch() as unknown as BranchEntry[];
		let compacted = false;
		for (let at = branch.length - 1; at >= 0; at--) {
			const entry = branch[at] as BranchEntry;
			if (entry.type === "compaction") compacted = true;
			const message = entry.message;
			if (entry.type !== "message" || message?.role !== "toolResult"
				|| message.isError) continue;
			if (message.toolName !== DelegationContract.TOOL) continue;
			const receipt = (message.details as
				{ receipt?: DelegationReceipt } | undefined)?.receipt;
			if (DelegationContract.accepts(receipt)) {
				return { receipt, compacted };
			}
		}
		return { compacted: false };
	}
}
