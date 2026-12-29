/**
 * pi-daemon — the delegation contract.
 *
 * One responsibility: own the terms the model reads, and the rule that
 * refuses an assessment that contradicts itself or the registry. Routes
 * and replacement proofs word their own answers. The version moves with
 * the terms, so a receipt written under older terms stops counting and
 * the session assesses again.
 */

import type { DelegationReceipt, DelegationUnit } from "./ledger.ts";
import type { DelegatedSession, DelegationRegistry } from "./registry.ts";
import { DelegationReplacement } from "./replacement.ts";
import { DelegationRoutes } from "./routes.ts";
import type { TaskSize } from "./task-size.ts";

/** What one unit of an assessment declares. */
export interface DelegationUnitRequest extends DelegationUnit {
	/** The unit ids this one must wait for; empty when it can start now. */
	after: string[];
}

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
	static readonly VERSION = 9;
	/** The one tool that records an assessment. */
	static readonly TOOL = "pre_delegation";
	/** The custom message that carries the one close notice. */
	static readonly CLOSE_NOTICE = "pi-delegation-close";
	/** The closing obligation every launch carries. */
	static readonly CLOSING =
		"When a unit reports, close every session launched for it: " +
		"`session_stop` on its name here, `comms_reach` action \"stop\" with " +
		"its node on a peer. The unit stays unsettled until the stop confirms " +
		"the run ended.";
	/** The fewest agents a split runs at the same time. */
	static readonly PARALLEL = 2;
	/** Why a task stays in this session. */
	static readonly EXEMPTIONS = [
		"explicit-instructions",
		"sensitive",
		"integration",
		"unavailable",
		"indivisible",
	] as const;

	constructor(
		private readonly replacement: DelegationReplacement =
			new DelegationReplacement(),
	) {}

	/** Whether a receipt was written under the current terms. */
	static accepts(
		receipt: DelegationReceipt | undefined,
	): receipt is DelegationReceipt {
		return receipt?.version === DelegationContract.VERSION;
	}

	/** The one actionable close instruction for a launch, here or on a peer. */
	static closeInstruction(session: DelegatedSession): string {
		const peer = session.peerTarget;
		const from = peer === undefined ? "" : ` from node "${peer}"`;
		const call = peer === undefined
			? `session_stop ${JSON.stringify({ name: session.name })}`
			: `comms_reach ${JSON.stringify({
				action: "stop", name: session.name, node: peer })}`;
		const stop = session.stop?.state;
		const tail = stop === "pending"
			? " The stop is pending. Repeat the same call after the run exits."
			: stop === "refused"
				? ` The last stop was refused (${session.stop?.reason ?? "unknown"}).`
				: "";
		return `Delegated agent "${session.agentId}" reported${from}. Close it ` +
			`with ${call}. The unit stays unsettled until the run is confirmed ` +
			"ended." + tail;
	}

	/** What the model reads before it calls the assessment tool. */
	description(): string {
		return "Call before implementation work to state whether the task is " +
			"split across spawned agents or kept here. List every bounded " +
			"unit of the task, including each piece that could run at the same " +
			"time: two or more units that can all start now are split with " +
			"comms_spawn at any size unless an exemption applies, a task a " +
			"single unit covers is kept only under an exemption, and an " +
			"independent audit is a split of one. The first " +
			"call returns the delegation contract; call again when the gate " +
			"asks or the task changes. Call it after the session's other " +
			"prerequisites, whose reading otherwise counts as growth. " +
			DelegationContract.CLOSING;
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
			"- Parallelize as much as the work allows. Every piece that can run ",
			"  at the same time is its own unit with an empty after, and each ",
			"  gets its own session with comms_spawn in one batch, before you do ",
			"  anything else: a session that waits on one unit while another ",
			"  piece could already be running wastes the window. Give each ",
			"  session its directory, its task and where to report.",
			"- Two or more units that can all start now are a split at any size; ",
			"  context size never decides it. A compaction re-arms the ",
			"  assessment, and a zero band turns the growth-based re-arming off ",
			"  alone.",
			"- List every piece, including the ones you mean to keep: a unit that ",
			"  waits on another is work in series and keeps honestly, while one ",
			"  merged unit hides the parallel work inside it and needs an ",
			"  exemption.",
			"- An independent audit is the exception: a split of that one ",
			"  unit, with fresh \"independent-audit\", stands at any size.",
			"- Keep work in series here. Spawn no agent outside an accepted ",
			"  split; one the user asks for needs delegation.enabled turned off.",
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
			"- Ask each worker to send its final report to the parent with ",
			"  comms_send and kind \"report\"; use other kinds for progress and ",
			"  questions. Acknowledge the report as required by comms. " +
			DelegationContract.CLOSING,
			"- Never wait on a worker: keep working while it runs. Its report ",
			"  arrives by mail, and a wait is a call you choose, never something ",
			"  the tools do to you.",
			"- A launch stays open until its stop confirms the run ended. ",
			"  Reusing a reported unit waits for that close; acknowledging its ",
			"  report does not settle it.",
			"- Keeping needs an exemption in three cases: a unit already has a ",
			"  session (reuse it), two or more units can all start now (split ",
			"  them), or one unit covers the whole task (name every piece ",
			"  instead, or say why it is one):",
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
			"  conversation was compacted. The same three rules then decide ",
			"  whether keeping needs an exemption.",
			"- comms_spawn is refused for an id this conversation already launched, " +
				"for an id no accepted split assigned, or while the work has outgrown " +
				"its last assessment. A reported unit refuses its own spawn, send and " +
				"reopen until it is closed. A session comms_spawn started owes every " +
				"launch it makes the same close.",
		].join("\n");
	}

	/** Why an assessment is refused, or undefined when it stands. */
	refusal(
		request: DelegationRequest,
		registry: DelegationRegistry,
	): string | undefined {
		const ids = request.units.map((unit) => unit.id);
		if (new Set(ids).size !== ids.length) {
			return "pre_delegation: each unit needs its own id.";
		}
		if (request.units.length === 0) {
			return "pre_delegation: name at least one unit of the task.";
		}
		const open = registry.awaitingClose(new Set(ids));
		if (open.length > 0) {
			return open.map((session) =>
				`pi-daemon: ${DelegationContract.closeInstruction(session)}`)
				.join("\n");
		}
		const unproven = this.replacement.refusal(request, registry);
		if (unproven !== undefined) return unproven;
		const held = request.units.filter((unit) => registry.running(unit.id));
		const ready = request.units.filter((unit) => unit.after.length === 0);
		const parallel = ready.length >= DelegationContract.PARALLEL;
		if (request.decision === "split") {
			// An independent audit is one fresh session, whatever the size.
			if (request.units.length === 1 && ready.length === 1
				&& request.units[0]?.fresh === "independent-audit") {
				return undefined;
			}
			// Only sessions that already exist: nothing new is delegated.
			if (request.units.every((unit) => held.includes(unit)
				&& !unit.fresh)) return undefined;
			if (!parallel || ready.length < request.units.length) {
				return "pre_delegation: a split names two or more units that can " +
					"all run at the same time, or only units that already have a " +
					"session, or one independent audit. Leave out a unit that waits " +
					"on another until its input exists, or declare keep.";
			}
			return undefined;
		}
		const covered = request.exemption === "indivisible"
			? request.units.length === 1 && held.length === 0
			: request.exemption !== undefined;
		const single = request.units.length === 1;
		const contradicts = held.length > 0 || parallel || single;
		if (covered || !contradicts) return undefined;
		const why = held.length > 0
			? `${held.map((unit) => unit.id).join(", ")} already has a session`
			: parallel
				? `you named ${ready.length} units that can all start now`
				: "one unit covers the whole task, which hides the pieces that " +
					"could run at the same time";
		return `pre_delegation: keep contradicts the work: ${why}. ` +
			"Declare split when two or more units can run at the same time, " +
			"naming every piece as its own unit (a piece that waits on another " +
			"is fine); otherwise repeat keep with the exemption that applies: " +
			`${DelegationContract.EXEMPTIONS.join(", ")}.`;
	}

	/** The measurement, stated so the model can judge it. */
	figure(size: TaskSize): string {
		const used = size.reading
			? `${size.reading.tokens} of ${size.reading.window} ` +
				"context tokens are in use"
			: "context usage is unavailable";
		if (size.compacted) {
			return "the conversation was compacted since the last assessment; " +
				used;
		}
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
		const start = receipt.decision === "split"
			? ["Start every unit's session now, in one batch, then keep working: " +
				"a worker's report arrives by mail, never by waiting."]
			: [];
		return [
			`Recorded: ${receipt.decision}, ${receipt.units.length} unit(s)` +
				`${exemption}.`,
			`Measured: ${this.figure(size)}.`,
			...start,
			DelegationContract.CLOSING,
		].join("\n");
	}

	/** The reason a duplicate launch is refused. */
	duplicate(session: DelegatedSession): string {
		return `pi-daemon: comms_spawn is blocked: "${session.agentId}" was ` +
			"already launched by this conversation. Reuse it: " +
			`${DelegationRoutes.reach(session)} ` +
			"If comms_reach finds no session or file, " +
			"or this work must be independent, call pre_delegation again with " +
			"fresh on that unit. Nothing was launched. " +
			DelegationContract.CLOSING;
	}

	/** The reason a launch no receipt assigned is refused. */
	unassigned(agentId: string): string {
		return `pi-daemon: comms_spawn is blocked: "${agentId}" is not a unit of ` +
			"an accepted split. Call pre_delegation, wait for it to return, and " +
			"launch the ids it assigns; an independent audit is one unit with " +
			"fresh \"independent-audit\"; a launch the user asks for directly " +
			"needs delegation.enabled turned off. Nothing was launched. " +
			DelegationContract.CLOSING;
	}

	/** The reason a launch waits for a new assessment. */
	reassess(): string {
		return "pi-daemon: comms_spawn is blocked: the delegation assessment no " +
			"longer covers the work. Call pre_delegation, wait for it to return, " +
			"then launch the ids it assigns. Nothing was launched. " +
			DelegationContract.CLOSING;
	}
}
