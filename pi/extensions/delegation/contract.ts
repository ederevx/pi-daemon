/**
 * pi-daemon — the delegation contract.
 *
 * One responsibility: own every string the delegation gate shows the model,
 * and the rule that refuses an assessment contradicting itself or the
 * measured size. The version moves with the terms, so a receipt written
 * under older terms stops counting and the session assesses again.
 */

import type { DelegationReceipt, DelegationUnit } from "./ledger.ts";
import type { DelegatedSession, DelegationRegistry } from "./registry.ts";
import type { TaskSize } from "./task-size.ts";

/** What one unit of an assessment declares. */
export interface DelegationUnitRequest extends DelegationUnit {
	/** The unit ids this one must wait for; empty when it can start now. */
	after: string[];
	/** Why this unit's recorded session cannot serve, and the evidence. */
	fresh?: FreshReason;
	/** Why an independent audit must not learn from the session it replaces. */
	independenceReason?: string;
}

/** The only reasons a unit may replace its recorded session. */
export type FreshReason = "gone" | "independent-audit";

/** What one assessment declares. */
export interface DelegationRequest {
	acknowledge?: true;
	decision: "split" | "keep";
	units: DelegationUnitRequest[];
	exemption?: string;
	reason: string;
}

export class DelegationContract {
	/** Bump when the terms change; receipts of an older version stop counting. */
	static readonly VERSION = 5;
	/** The one tool that records an assessment. */
	static readonly TOOL = "pre_delegation";
	/** The fewest agents a split runs at the same time. */
	static readonly PARALLEL = 2;
	/** Why a large task stays in this session. */
	static readonly EXEMPTIONS = [
		"explicit-instructions",
		"sensitive",
		"integration",
		"unavailable",
		"indivisible",
	] as const;

	/** Whether a receipt was written under the current terms. */
	static accepts(
		receipt: DelegationReceipt | undefined,
	): receipt is DelegationReceipt {
		return receipt?.version === DelegationContract.VERSION;
	}

	/** What the model reads before it calls the assessment tool. */
	description(): string {
		return "Call before implementation work to state whether the task is " +
			"split across spawned agents or kept here. List every " +
			"bounded unit; a large task with two or more " +
			"units that can run at the same time is split with comms_spawn " +
			"unless an exemption applies; anything else is kept. The first " +
			"call returns the delegation contract; call again when the gate " +
			"asks or the task changes. Call it after the session's other " +
			"prerequisites, whose reading otherwise counts as growth.";
	}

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
			"  verification). List in its after what it must wait for; leave it ",
			"  empty when it can start now.",
			"- Split only when the task is large and two or more units can run at ",
			"  the same time. Large means the context in use has reached the ",
			"  configured share of the model's window. A size that cannot be read ",
			"  is not large, and neither is a compaction: a compaction re-arms the ",
			"  assessment, and a zero band turns off the growth-based re-arming ",
			"  alone. Start one session per unit with comms_spawn, all at once, ",
			"  and give each its directory, its task and where to report.",
			"- Keep every other task here. Spawn no agent outside an accepted ",
			"  split unless the user asks for that agent.",
			"- Keep planning, integration, conflict resolution and final ",
			"  validation here. Read a worker's artifacts before using them.",
			"- Reuse before spawning. A unit keeps its id, and its id keeps one ",
			"  session: send follow-up work, fixes and questions to the session ",
			"  that already holds the context, under the same unit id.",
			"    1. Reach it: comms_reach open by name. It answers for a live ",
			"       session and reopens a stopped one.",
			"    2. Hand it the work with comms_send, saying what changed since ",
			"       and which agent id to report to.",
			"    3. Spawn only a unit with no session, using the ids ",
			"       pre_delegation gives.",
			"  A session launched moments ago may have no file to open yet: ",
			"  send to it.",
			"- A launch that went unanswered is retried with the same ids and ",
			"  the same task. After a failed one, call pre_delegation again, ",
			"  naming the units still running too, and use the ids it gives. One ",
			"  refused as request-conflict or name-taken already exists: reuse it.",
			"- Replace a unit's session only with evidence: fresh \"gone\" after " +
			"  an inspection found no run and no conversation left, or " +
			"  fresh \"independent-audit\" with its independenceReason saying what " +
			"  the work must not learn. An independent audit that is delegated is " +
			"  always fresh.",
			"- Stopping an idle session at the end of a task is fine: its ",
			"  conversation stays, and reaching it again resumes it.",
			"- Keep a large task that has parallel units, or has outgrown its ",
			"  last assessment, only under an exemption:",
			"    explicit-instructions - the request fully determines every step",
			"    sensitive - the work touches secrets that must not leave this session",
			"    integration - what remains combines units already delegated",
			"    unavailable - sessions cannot be spawned; tell the user so",
			"    indivisible - one unit that cannot be broken into two that run at once",
			"",
			"Before each new task's first implementation call, call " +
				"pre_delegation again",
			"if its units differ, and state in your visible reply:",
			"    Delegation: split - <unit ids>; reused: <unit ids, or none>.",
			"    Delegation: keep - <one-line reason>.",
			"",
			"Gate:",
			"- edit, write, bash, powershell and daemon_tasks submit wait for ",
			"  the first assessment in a conversation.",
			"- They wait again once the work has grown past the configured ",
			"  share of the model's window since the last assessment, or the ",
			"  conversation was compacted. Keeping a large task then needs an ",
			"  exemption.",
			"- comms_spawn is refused only for an agent id this conversation " +
				"already launched. Nothing else is blocked, and a session " +
				"started by comms_spawn is exempt until it is reopened.",
		].join("\n");
	}

	/** Why an assessment is refused, or undefined when it stands. */
	refusal(
		request: DelegationRequest,
		size: TaskSize,
		registry: DelegationRegistry,
	): string | undefined {
		const ids = request.units.map((unit) => unit.id);
		if (new Set(ids).size !== ids.length) {
			return "pre_delegation: each unit needs its own id.";
		}
		if (request.units.length === 0) {
			return "pre_delegation: name at least one unit of the task.";
		}
		const freshFault = this.freshFault(request, registry);
		if (freshFault !== undefined) return freshFault;
		const held = request.units.filter((unit) => registry.running(unit.id));
		const ready = request.units.filter((unit) => unit.after.length === 0);
		const parallel = ready.length >= DelegationContract.PARALLEL;
		if (request.decision === "split") {
			// Only sessions that already exist: nothing new is delegated.
			if (request.units.every((unit) => held.includes(unit)
				&& !unit.fresh)) return undefined;
			if (!parallel || ready.length < request.units.length) {
				return "pre_delegation: a split names two or more units that can " +
					"all run at the same time, or only units that already have a " +
					"session. Leave out a unit that waits on another until its " +
					"input exists, or declare keep.";
			}
			if (size.large === false) {
				return "pre_delegation: this task is too small to split: " +
					`${this.figure(size)}; a split starts at ` +
					`${size.largePercent}% of the window. Declare keep.`;
			}
			return size.large === undefined
				? "pre_delegation: a split needs the task's measured size, and " +
					`this session has none: ${this.figure(size)}. Declare keep.`
				: undefined;
		}
		const covered = request.exemption === "indivisible"
			? request.units.length === 1 && held.length === 0
			: request.exemption !== undefined;
		const contradicts = held.length > 0
			|| (size.large === true && (parallel || size.outgrown));
		if (covered || !contradicts) return undefined;
		const why = held.length > 0
			? `${held.map((unit) => unit.id).join(", ")} already has a session`
			: parallel
				? `you named ${ready.length} independent units`
				: this.figure(size);
		return `pre_delegation: keep contradicts the task's size: ${why}. ` +
			"Declare split if two or more units can run at the same time; " +
			"otherwise merge dependent units into one and repeat keep with " +
			`the exemption that applies: ${DelegationContract.EXEMPTIONS.join(", ")}.`;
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

	/** How each unit of a split is reached, and what else is running. */
	routes(
		receipt: DelegationReceipt,
		previous: DelegationReceipt | undefined,
		registry: DelegationRegistry,
	): string {
		const lines: string[] = [];
		const named = new Set(receipt.units.map((unit) => unit.agentId));
		for (const { id, agentId } of receipt.units) {
			if (!agentId) continue;
			const session = registry.session(agentId);
			lines.push(session
				? `- ${id}: reuse. ${this.reach(session)}`
				: `- ${id}: spawn. comms_spawn with agentId and requestId ` +
					`both "${agentId}".`);
		}
		for (const session of registry.all()) {
			if (named.has(session.agentId)) continue;
			const unit = registry.unit(session.agentId);
			lines.push(`- also yours: ${session.agentId}` +
				(unit ? ` (unit ${unit.id}: ${unit.work})` : "") +
				(unit ? ". If it fits this work, call again with its unit id."
					: "."));
		}
		for (const { id, agentId } of previous?.units ?? []) {
			if (agentId && !named.has(agentId) && !registry.session(agentId)) {
				lines.push(`- never started: ${id}.`);
			}
		}
		return lines.length === 0 ? "" : ["Sessions:", ...lines].join("\n");
	}

	/** How to reach one recorded session, for a live one or a stopped one. */
	reach(session: DelegatedSession): string {
		const node = session.node ? `, node "${session.node}"` : "";
		return `comms_reach action "open", name "${session.name}"${node}; ` +
			`then comms_send to "${session.agentId}"${node}.`;
	}

	/** Why a replacement claim is not allowed, or undefined when it stands. */
	private freshFault(
		request: DelegationRequest,
		registry: DelegationRegistry,
	): string | undefined {
		for (const unit of request.units) {
			if (unit.fresh === undefined) {
				if (unit.independenceReason !== undefined) {
					return `pre_delegation: ${unit.id} gives an independence reason ` +
						"without asking for a fresh session: name fresh " +
						"\"independent-audit\".";
				}
				continue;
			}
			if (unit.fresh === "independent-audit") {
				if (!unit.independenceReason?.trim()) {
					return `pre_delegation: ${unit.id} asks for an independent audit, so ` +
						"it needs independenceReason: what the work must not learn from " +
						"the session it replaces.";
				}
				continue;
			}
			if (unit.independenceReason !== undefined) {
				return `pre_delegation: ${unit.id} asks for a gone session, not an ` +
					"independent one; drop independenceReason.";
			}
			const agentId = registry.current(unit.id);
			if (agentId === undefined || !registry.gone(agentId)) {
				const session = agentId === undefined ? undefined
					: registry.session(agentId);
				return `pre_delegation: ${unit.id} claims its session is gone, but no ` +
					"inspection after its launch showed it inactive with no " +
					"conversation. Call comms_reach action \"inspect\" on " +
					`${session ? `name "${session.name}"` : "the unit's session"} and ` +
					"repeat with fresh: gone.";
			}
		}
		return undefined;
	}

	/** The reason a duplicate launch is refused. */
	duplicate(session: DelegatedSession): string {
		return `pi-daemon: comms_spawn is blocked: "${session.agentId}" was ` +
			"already launched by this conversation. Reuse it: " +
			`${this.reach(session)} If comms_reach finds no session or file, ` +
			"or this work must be independent, call pre_delegation again with " +
			"fresh on that unit. Nothing was launched.";
	}

	/** The reason a launch no receipt assigned is refused. */
	unassigned(agentId: string): string {
		return `pi-daemon: comms_spawn is blocked: "${agentId}" is not a unit of ` +
			"an accepted split. Call pre_delegation, wait for it to return, and " +
			"launch the ids it assigns; a launch the user asks for directly needs " +
			"delegation.enabled turned off. Nothing was launched.";
	}

	/** The reason a launch waits for a new assessment. */
	reassess(): string {
		return "pi-daemon: comms_spawn is blocked: the delegation assessment no " +
			"longer covers the work. Call pre_delegation, wait for it to return, " +
			"then launch the ids it assigns. Nothing was launched.";
	}
}
