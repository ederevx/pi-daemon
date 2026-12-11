/**
 * pi-daemon — the delegated-session registry.
 *
 * One responsibility: read the session file back into the launches this
 * conversation made — which unit got which agent id, which session each id
 * started, whether it reported, and whether its close was confirmed. It
 * reads every entry, not the active branch: a worker is a process in the
 * world, so moving to an older branch with `/tree` does not end it. A fork
 * keeps the recorded ids; only an id it mints itself carries its own
 * session tag.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { COMMS_LOG } from "../comms/branch-log.ts";
import { SessionName } from "../sessions/session-name.ts";
import { DelegationContract } from "./contract.ts";
import type {
	BranchEntry,
	DelegationReceipt,
	DelegationUnit,
} from "./ledger.ts";

/** One session this conversation launched. */
export interface DelegatedSession {
	agentId: string;
	name: string;
	node?: string;
	/** The unit whose split launched it, once a receipt names it. */
	unit?: string;
	/** The peer node this spawn was explicitly directed at; absent locally. */
	peerTarget?: string;
	/** The parent address the launch was opened for. */
	parent?: { agentId?: string; nodeId?: string };
	/** The report its close is owed for. */
	report?: { messageId: string; at: number };
	/** The one notice already written for that report. */
	noticeAt?: number;
	/** The latest close attempt: only `ended` settles the unit. */
	stop?: {
		at: number;
		state: "pending" | "refused" | "ended";
		reason?: string;
	};
}

/** What an inspection of one name found, and where it was taken. */
export interface Inspection {
	readonly at: number;
	readonly name: string;
	readonly node?: string;
	readonly run?: string;
	readonly conversation?: string;
	/** The entry it came from, so a branch without it cannot cite it. */
	readonly entry?: unknown;
}

/** One launch's report, kept until the launch is known. */
interface Report {
	agentId: string;
	messageId: string;
	at: number;
	node?: string;
	to?: { agentId?: string; nodeId?: string };
}

/** One stop result - a session_stop or a comms_reach stop - attributed to
 *  the call that made it. */
interface CloseEvidence {
	agentId: string;
	at: number;
	ended: boolean;
	error?: string;
	reason?: string;
}

/** One piece of close evidence, in the order the file carries it. */
type Evidence =
	| { readonly at: number; readonly report: Report }
	| { readonly at: number; readonly close: CloseEvidence }
	| { readonly at: number; readonly notice: string };

export class DelegationRegistry {
	/** The daemon's code for a name it holds no record of. */
	private static readonly NO_SESSION = "no-session";

	/** Every agent id a unit was given, oldest first. */
	private readonly given = new Map<string, string[]>();
	private readonly units = new Map<string, DelegationUnit>();
	private readonly sessions = new Map<string, DelegatedSession>();
	private readonly failures = new Set<string>();
	/** When each agent id's launch was answered, so evidence can follow it. */
	private readonly launchTimes = new Map<string, number>();
	/** The newest inspection of one name on one node. */
	private readonly inspections = new Map<string, Inspection>();
	/** The entries on the active branch: evidence must be among them. */
	private readonly branch = new Set<unknown>();
	/** Where each launch was initiated in the file, for report bounds. */
	private readonly spawnAt = new Map<string, number>();

	private constructor(readonly sessionId: string) {}

	/** The launches and assessments this session file records. */
	static read(
		ctx: Pick<ExtensionContext, "sessionManager">,
	): DelegationRegistry {
		const registry = new DelegationRegistry(
			ctx.sessionManager.getSessionId());
		const entries = ctx.sessionManager.getEntries() as unknown as BranchEntry[];
		for (const entry of ctx.sessionManager.getBranch() as unknown[]) {
			registry.branch.add(entry);
		}
		const byId = new Map<string, BranchEntry>();
		const index = new Map<BranchEntry, number>();
		for (const [at, entry] of entries.entries()) {
			index.set(entry, at);
			if (typeof entry.id === "string") byId.set(entry.id, entry);
		}
		const calls: Array<{
			id: string; name?: string; args?: Record<string, unknown>; at: number;
		}> = [];
		const evidence: Evidence[] = [];
		for (const [at, entry] of entries.entries()) {
			const message = entry.message;
			if (entry.type === "message" && message?.role === "assistant") {
				registry.calls(calls, message.content, at);
				continue;
			}
			if (entry.type === "custom" && entry.customType === COMMS_LOG) {
				const report = registry.report(entry, at);
				if (report) evidence.push({ at, report });
				continue;
			}
			if (entry.type === "custom_message"
				&& entry.customType === DelegationContract.CLOSE_NOTICE) {
				const agentId = (entry.details as { agentId?: unknown } | undefined)
					?.agentId;
				if (typeof agentId === "string") evidence.push({ at, notice: agentId });
				continue;
			}
			if (entry.type !== "message" || message?.role !== "toolResult") continue;
			const details = message.details as
				Record<string, unknown> | undefined;
			if (message.toolName === "comms_spawn") {
				registry.launch(message, details, at, entry, byId, index);
			}
			if (message.toolName === "comms_reach") {
				registry.inspection(details, at, entry);
				const close = registry.reachClose(details, at);
				if (close) evidence.push({ at, close });
			}
			if (message.toolName === "session_stop") {
				const close = registry.close(message, at, entry, byId, calls);
				if (close) evidence.push({ at, close });
			}
			if (message.toolName === DelegationContract.TOOL && !message.isError) {
				registry.receipt(details?.receipt as
					DelegationReceipt | undefined);
			}
		}
		registry.settle(evidence);
		return registry;
	}

	/** The session a unit's current id launched, if it did. */
	running(unitId: string): DelegatedSession | undefined {
		const agentId = this.given.get(unitId)?.at(-1);
		return agentId === undefined ? undefined : this.sessions.get(agentId);
	}

	/** The session an agent id started, whatever unit it served. */
	session(agentId: string): DelegatedSession | undefined {
		return this.sessions.get(agentId);
	}

	/**
	 * Whether one launch is the one a node selection names: no node means the
	 * local daemon, and an explicit node may be the launch's own node record or
	 * the peer selector the launch was made with.
	 */
	private on(session: DelegatedSession, node: string | undefined): boolean {
		if (node === undefined) return session.peerTarget === undefined;
		return session.peerTarget === node || session.node === node;
	}

	/** The unique launch one hosted name reaches on that node (local default). */
	named(name: string, node?: string): DelegatedSession | undefined {
		const matches = [...this.sessions.values()].filter((session) =>
			this.on(session, node)
			&& (session.name === name
				|| SessionName.alternate(session.name) === name));
		return matches.length === 1 ? matches[0] : undefined;
	}

	/** The launch one agent id addresses on that node (local default). */
	sentTo(agentId: string, node?: string): DelegatedSession | undefined {
		const session = this.sessions.get(agentId);
		if (!session) return undefined;
		return this.on(session, node) ? session : undefined;
	}

	/** What an agent id was given to do; absent for an unlabelled launch. */
	unit(agentId: string): DelegationUnit | undefined {
		return this.units.get(agentId);
	}

	/** Every session this conversation launched that settled. */
	all(): DelegatedSession[] {
		return [...this.sessions.values()];
	}

	/** Where in the file an id's launch was answered. */
	launchedAt(agentId: string): number | undefined {
		return this.launchTimes.get(agentId);
	}

	/** The newest inspection of a session's name on that session's node. */
	inspectionOf(session: DelegatedSession): Inspection | undefined {
		return this.inspections.get(DelegationRegistry.key(session));
	}

	/** Whether an entry is on the active branch. */
	onBranch(entry: unknown): boolean {
		return this.branch.has(entry);
	}

	/** Every agent id a unit was given, oldest first. */
	ids(unitId: string): readonly string[] {
		return this.given.get(unitId) ?? [];
	}

	/** The newest agent id a unit was given. */
	current(unitId: string): string | undefined {
		return this.ids(unitId).at(-1);
	}

	/** Whether an id's launch was answered as failed. */
	failed(agentId: string): boolean {
		return this.failures.has(agentId);
	}

	/** Launches that reported and whose close is not yet confirmed ended. */
	awaitingClose(unitIds?: ReadonlySet<string>): DelegatedSession[] {
		return [...this.sessions.values()].filter((session) =>
			this.owesClose(session)
			&& (unitIds === undefined
				|| (session.unit !== undefined && unitIds.has(session.unit))));
	}

	/** Whether a launch reported and its run is not yet confirmed ended. */
	owesClose(session: DelegatedSession): boolean {
		return session.report !== undefined && session.stop?.state !== "ended";
	}

	/** Every assistant tool call. */
	private calls(
		calls: Array<{
			id: string; name?: string; args?: Record<string, unknown>; at: number;
		}>,
		content: unknown,
		at: number,
	): void {
		if (!Array.isArray(content)) return;
		for (const item of content as Array<Record<string, unknown>>) {
			if (item?.type !== "toolCall" || typeof item.id !== "string") continue;
			const args = item.arguments && typeof item.arguments === "object"
				? item.arguments as Record<string, unknown> : undefined;
			calls.push({
				id: item.id,
				at,
				...(typeof item.name === "string" ? { name: item.name } : {}),
				...(args ? { args } : {}),
			});
		}
	}

	/** The report one received log entry carries, when it is one. */
	private report(entry: BranchEntry, at: number): Report | undefined {
		const data = entry.data;
		if (data?.direction !== "received" || data.kind !== "report") {
			return undefined;
		}
		const messageId = data.messageId;
		const from = data.from as { agentId?: unknown; nodeId?: unknown } | undefined;
		const agentId = from?.agentId;
		if (typeof agentId !== "string" || typeof messageId !== "string"
			|| !messageId) return undefined;
		const to = data.to as { agentId?: unknown; nodeId?: unknown } | undefined;
		return {
			agentId,
			messageId,
			at,
			...(typeof from?.nodeId === "string" ? { node: from.nodeId } : {}),
			...(to ? { to: {
				...(typeof to.agentId === "string" ? { agentId: to.agentId } : {}),
				...(typeof to.nodeId === "string" ? { nodeId: to.nodeId } : {}),
			} } : {}),
		};
	}

	/** One assessment's unit ids, so a later assessment reuses them. */
	private receipt(receipt: DelegationReceipt | undefined): void {
		for (const unit of receipt?.units ?? []) {
			if (!unit.agentId) continue;
			this.units.set(unit.agentId, unit);
			const given = this.given.get(unit.id) ?? [];
			if (!given.includes(unit.agentId)) given.push(unit.agentId);
			this.given.set(unit.id, given);
			const session = this.sessions.get(unit.agentId);
			if (session) session.unit = unit.id;
		}
	}

	/** A launch answer that settled; an uncertain one is not a record, so
	 *  its id stays the one a retry replays. */
	private launch(
		message: NonNullable<BranchEntry["message"]>,
		details: Record<string, unknown> | undefined,
		at: number,
		entry: BranchEntry,
		byId: Map<string, BranchEntry>,
		index: Map<BranchEntry, number>,
	): void {
		const answer = details?.answer as {
			status?: string;
			agent?: { agentId?: string; nodeId?: string };
			parent?: { agentId?: string; nodeId?: string };
			session?: { name?: string };
		} | undefined;
		const agentId = answer?.agent?.agentId;
		if (!agentId) return;
		if (answer.status === "failed") this.failures.add(agentId);
		this.launchTimes.set(agentId, at);
		if (answer.status !== "spawned") return;
		if (this.sessions.has(agentId)) return;
		const argv = details?.argv as string[] | undefined;
		const verb = argv?.indexOf("spawn") ?? -1;
		const peerTarget = verb > 0
			? argv?.slice(0, verb).find((word) => word.startsWith("--at="))
				?.slice("--at=".length)
			: undefined;
		const callId = message.toolCallId;
		const spawnCall = typeof callId === "string"
			? this.ancestry(entry, byId).find((ancestor) =>
				this.toolArgs(ancestor, "comms_spawn", callId) !== undefined)
			: undefined;
		if (!this.spawnAt.has(agentId)) {
			this.spawnAt.set(agentId,
				spawnCall ? index.get(spawnCall) ?? at : at);
		}
		const unit = this.units.get(agentId)?.id;
		this.sessions.set(agentId, {
			agentId,
			name: answer.session?.name ?? agentId,
			...(answer.agent?.nodeId ? { node: answer.agent.nodeId } : {}),
			...(peerTarget ? { peerTarget } : {}),
			...(unit ? { unit } : {}),
			...(answer.parent ? { parent: { ...answer.parent } } : {}),
		});
	}

	/** One session_stop result, attributed through its call's name. */
	private close(
		message: NonNullable<BranchEntry["message"]>,
		at: number,
		entry: BranchEntry,
		byId: Map<string, BranchEntry>,
		calls: Array<{
			id: string; name?: string; args?: Record<string, unknown>; at: number;
		}>,
	): CloseEvidence | undefined {
		const toolCallId = message.toolCallId;
		const ancestor = typeof toolCallId === "string"
			? this.ancestry(entry, byId).find((candidate) =>
				this.toolArgs(candidate, "session_stop", toolCallId) !== undefined)
			: undefined;
		// Only a transcript without persisted ancestry may fall back to the
		// file-wide record; an attributed result never borrows another branch.
		const fallback = typeof toolCallId === "string" && !ancestor
			&& entry.id === undefined
			? [...calls].reverse().find((candidate) =>
				candidate.id === toolCallId
				&& candidate.name === "session_stop"
				&& candidate.at <= at)
			: undefined;
		const requested = ancestor
			? this.toolArgs(ancestor, "session_stop",
				toolCallId as string)?.name
			: fallback?.args?.name;
		if (typeof requested !== "string" || !requested.trim()) return undefined;
		// Only the local daemon can stop a local launch; a peer-targeted
		// launch keeps its own node's stop evidence.
		const target = this.named(requested.trim());
		if (!target) return undefined;
		const details = message.details as {
			ok?: boolean;
			name?: string;
			ended?: boolean;
			error?: string;
			response?: { message?: string };
		};
		if (!message.isError && details?.ok === true) {
			const name = details.name;
			if (name !== target.name) return undefined;
			return {
				agentId: target.agentId,
				at,
				ended: details.ended === true,
			};
		}
		if (message.isError && details?.ok === false
			&& typeof details.error === "string") {
			const reason = typeof details.response?.message === "string"
				? `${details.error}: ${details.response.message}`
				: details.error;
			return this.refused(target.agentId, at, details.error, reason);
		}
		return undefined;
	}

	/** A refused stop: a name with no record has no run left to end. */
	private refused(
		agentId: string,
		at: number,
		error: string,
		reason: string = error,
	): CloseEvidence {
		return error === DelegationRegistry.NO_SESSION
			? { agentId, at, ended: true }
			: { agentId, at, ended: false, error, reason };
	}

	/** One comms_reach stop, attributed to the launch on the node it named. */
	private reachClose(
		details: Record<string, unknown> | undefined,
		at: number,
	): CloseEvidence | undefined {
		const reach = details?.reach as {
			action?: string; name?: string; node?: string; error?: string;
		} | undefined;
		if (reach?.action !== "stop" || !reach.name) return undefined;
		const answer = details?.answer as {
			name?: string; nodeId?: string; alive?: boolean;
		} | undefined;
		const target = this.named(answer?.name ?? reach.name, reach.node);
		if (!target) return undefined;
		if (reach.error !== undefined) {
			return this.refused(target.agentId, at, reach.error);
		}
		if (typeof answer?.alive !== "boolean") return undefined;
		if (target.node !== undefined && answer.nodeId !== undefined
			&& target.node !== answer.nodeId) return undefined;
		return { agentId: target.agentId, at, ended: !answer.alive };
	}

	/** One entry's ancestor chain, newest first, through persisted ids. */
	private ancestry(
		entry: BranchEntry,
		byId: Map<string, BranchEntry>,
	): BranchEntry[] {
		const chain: BranchEntry[] = [];
		let current: BranchEntry | undefined = entry;
		while (current) {
			chain.push(current);
			const parent = typeof current.parentId === "string"
				? byId.get(current.parentId) : undefined;
			if (!parent) break;
			current = parent;
		}
		return chain;
	}


	/** One assistant entry's arguments for the named call id, if it carries it. */
	private toolArgs(
		entry: BranchEntry,
		name: string,
		id: string,
	): Record<string, unknown> | undefined {
		const content = entry.message?.content;
		if (!Array.isArray(content)) return undefined;
		const call = (content as Array<Record<string, unknown>>).find((item) =>
			item?.type === "toolCall" && item.name === name && item.id === id);
		const args = call?.arguments;
		return args && typeof args === "object"
			? args as Record<string, unknown> : undefined;
	}

	/** Apply report, notice and close evidence in the order it was written. */
	private settle(evidence: readonly Evidence[]): void {
		for (const item of evidence) {
			if ("notice" in item) {
				const session = this.sessions.get(item.notice);
				if (session && session.noticeAt === undefined) {
					session.noticeAt = item.at;
				}
				continue;
			}
			if ("report" in item) {
				this.applyReport(item.report);
				continue;
			}
			this.applyClose(item.close);
		}
	}

	/** One report: the first, or a new envelope after a confirmed close,
	 *  owes a close. */
	private applyReport(report: Report): void {
		const session = this.sessions.get(report.agentId);
		if (!session) return;
		if (session.node && report.node && session.node !== report.node) return;
		if (session.parent?.agentId !== undefined
			&& report.to?.agentId !== undefined
			&& session.parent.agentId !== report.to.agentId) return;
		if (session.parent?.nodeId !== undefined
			&& report.to?.nodeId !== undefined
			&& session.parent.nodeId !== report.to.nodeId) return;
		const lower = this.spawnAt.get(report.agentId)
			?? this.launchTimes.get(report.agentId) ?? 0;
		if (report.at < lower) return;
		if (session.report?.messageId === report.messageId) return;
		if (this.owesClose(session)) return;
		session.report = { messageId: report.messageId, at: report.at };
		session.stop = undefined;
		session.noticeAt = undefined;
	}

	/** One close: the first confirmation of an ended run stands. */
	private applyClose(close: CloseEvidence): void {
		const session = this.sessions.get(close.agentId);
		if (!session || session.stop?.state === "ended") return;
		session.stop = close.ended
			? { at: close.at, state: "ended" }
			: close.error !== undefined
				? { at: close.at, state: "refused",
					reason: close.reason ?? close.error }
				: { at: close.at, state: "pending" };
	}

	/** One reach outcome on the branch: an inspection says what it found,
	 *  and any other reach aimed at that session withdraws an older absence.
	 *  The daemon answers to two spellings of a name, so an unreported target
	 *  withdraws both. */
	private inspection(
		details: Record<string, unknown> | undefined,
		at: number,
		entry: unknown,
	): void {
		const reach = details?.reach as {
			action?: string;
			name?: string;
			node?: string;
		} | undefined;
		if (!reach) return;
		const answer = details?.answer as {
			kind?: string;
			name?: string;
			nodeId?: string;
			run?: string;
			conversation?: string;
		} | undefined;
		const found = reach.action === "inspect"
			&& answer?.kind === "session-inspection";
		const canonical = answer?.name;
		// An open by file or session id names no target in the request, so
		// the answer's own name is the only thing to withdraw by.
		const aim = reach.name ?? canonical;
		if (aim === undefined) return;
		const node = answer?.nodeId ?? reach.node;
		if (!found) {
			const spellings = canonical ? [canonical]
				: [aim, SessionName.alternate(aim)];
			for (const name of spellings) {
				this.forget(name, node, at, entry);
			}
			return;
		}
		const name = canonical ?? aim;
		const seen: Inspection = {
			at,
			name,
			...(node ? { node } : {}),
			run: answer.run,
			conversation: answer.conversation,
			entry,
		};
		this.inspections.set(DelegationRegistry.key(seen), seen);
		// The other spelling must not keep an older claim alive.
		this.forget(SessionName.alternate(name), node, at, entry);
	}

	/** Withdraw every claim about one name, on one node when it is known. */
	private forget(
		name: string,
		node: string | undefined,
		at: number,
		entry: unknown,
	): void {
		for (const [key, held] of this.inspections) {
			if (held.name !== name) continue;
			if (node !== undefined && held.node !== node) continue;
			this.inspections.set(key, { ...held, at, entry, run: "unknown",
				conversation: "unknown" });
		}
	}

	/** One observation's key: the name, and the node when one is known. */
	private static key(where: { name: string; node?: string }): string {
		return `${where.node ?? ""}\u0000${where.name}`;
	}
}
