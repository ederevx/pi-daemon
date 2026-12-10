/**
 * pi-daemon — the delegation contract.
 *
 * One responsibility: own every string the delegation gate shows the model,
 * and the rule that refuses an assessment contradicting itself or the
 * measured size. The version moves with the terms, so a receipt written
 * under older terms stops counting and the session assesses again.
 */

import type { DelegationReceipt, DelegationUnit } from "./ledger.ts";
import type { TaskSize } from "./task-size.ts";

/** What one assessment declares. */
export interface DelegationRequest {
	decision: "split" | "keep";
	units: DelegationUnit[];
	exemption?: string;
	reason: string;
}

export class DelegationContract {
	/** Bump when the terms change; receipts of an older version stop counting. */
	static readonly VERSION = 1;
	/** The one tool that records an assessment. */
	static readonly TOOL = "pre_delegation";
	/** Why several units, or work past the band, stay in this session. */
	static readonly EXEMPTIONS = [
		"explicit-instructions",
		"sensitive",
		"integration",
		"unavailable",
	] as const;

	/** The catalogue a branch reads on its first assessment. */
	catalog(): string {
		return [
			`pi-daemon delegation contract v${DelegationContract.VERSION}`,
			"",
			"Assess, for every task, whether its work is split across spawned ",
			"agents or kept here. Splitting distributes the tokens: each ",
			"spawned session reads and reasons in its own context, and only ",
			"its report returns to yours.",
			"",
			"- A unit is a bounded piece of substantive work (analysis, ",
			"  investigation, comparison, design, implementation, review, ",
			"  verification) that can finish without waiting on another. ",
			"  Break one large piece into units first.",
			"- Split when there are two or more: start one session per unit ",
			"  with comms_spawn, run independent ones at the same time within ",
			"  what the host can carry, and give each its directory, its task ",
			"  and where to report.",
			"- Keep planning, integration, conflict resolution and final ",
			"  validation here. Read a worker's artifacts before using them.",
			"- Keep several units only under an exemption:",
			"    explicit-instructions - the request fully determines every step",
			"    sensitive - the work touches secrets that must not leave this session",
			"    integration - what remains combines units already delegated",
			"    unavailable - sessions cannot be spawned; tell the user so",
			"",
			"Before each new task's first implementation call, call " +
				"pre_delegation again",
			"if its units differ, and state in your visible reply:",
			"    Delegation: split - <unit ids>.",
			"    Delegation: keep - <one-line reason>.",
			"",
			"Gate:",
			"- edit, write, bash, powershell and daemon_tasks submit wait for ",
			"  the first assessment in a conversation.",
			"- They wait again once the work has grown past the configured ",
			"  share of the model's window since the last assessment, or the ",
			"  conversation was compacted. Keeping the work then needs an ",
			"  exemption.",
			"- Nothing else is blocked, and a session started by comms_spawn ",
			"  is exempt.",
		].join("\n");
	}

	/** Why an assessment is refused, or undefined when it stands. */
	refusal(request: DelegationRequest, size: TaskSize): string | undefined {
		const ids = request.units.map((unit) => unit.id);
		if (new Set(ids).size !== ids.length) {
			return "pre_delegation: each unit needs its own id.";
		}
		if (request.units.length === 0) {
			return "pre_delegation: name at least one unit of the task.";
		}
		if (request.decision === "split") {
			return request.units.length < 2
				? "pre_delegation: a split names two or more units. List them, " +
					"or declare keep."
				: undefined;
		}
		if (request.exemption || (request.units.length < 2 && !size.large)) {
			return undefined;
		}
		const why = request.units.length >= 2
			? `you named ${request.units.length} independent units`
			: this.figure(size);
		return `pre_delegation: keep contradicts the task's size: ${why}. ` +
			"Declare split with two or more units, or repeat keep with the " +
			`exemption that applies: ${DelegationContract.EXEMPTIONS.join(", ")}.`;
	}

	/** The measurement, stated so the model can judge it. */
	figure(size: TaskSize): string {
		if (size.compacted) {
			return "the conversation was compacted since the last assessment";
		}
		if (!size.reading) return "context usage is unavailable";
		const used = `${size.reading.tokens} of ${size.reading.window} ` +
			"context tokens are in use";
		return size.grownPercent === undefined ? used
			: `${used}, grown ${size.grownPercent.toFixed(1)}% of the window ` +
				"since the last assessment";
	}

	/** The reason a gated call is refused. */
	gateDenial(name: string, size: TaskSize, assessed: boolean): string {
		const why = assessed
			? "the work has outgrown its last delegation assessment " +
				`(${this.figure(size)})`
			: "this session has not assessed delegation";
		return `pi-daemon: "${name}" is blocked: ${why}. Call pre_delegation, ` +
			"wait for it to return, then retry this call. It was not run.";
	}

	/** The answer to one recorded assessment. */
	recorded(receipt: DelegationReceipt, size: TaskSize): string {
		const exemption = receipt.exemption ? `, exempt: ${receipt.exemption}` : "";
		return [
			`Recorded: ${receipt.decision}, ${receipt.units.length} unit(s)` +
				`${exemption}.`,
			`Measured: ${this.figure(size)}.`,
		].join("\n");
	}
}
