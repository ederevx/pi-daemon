/**
 * pi-daemon — the delegated-session registry.
 *
 * One responsibility: read the session file back into the launches this
 * conversation made — which unit got which agent id, and which session
 * each id started. It reads every entry, not the active branch: a worker
 * is a process in the world, so moving to an older branch with `/tree`
 * does not end it. A fork keeps the recorded ids; only an id it mints
 * itself carries its own session tag.
 */

import { createHash } from "node:crypto";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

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
}

/** What an inspection of one name found, and where it was taken. */
interface Inspection {
	at: number;
	name: string;
	node?: string;
	run?: string;
	conversation?: string;
	/** The entry it came from, so a branch without it cannot cite it. */
	entry?: unknown;
}

export class DelegationRegistry {
	/** Every agent id a unit was given, oldest first. */
	private readonly given = new Map<string, string[]>();
	private readonly units = new Map<string, DelegationUnit>();
	private readonly sessions = new Map<string, DelegatedSession>();
	private readonly failed = new Set<string>();
	/** When each agent id's launch was answered, so evidence can follow it. */
	private readonly launchedAt = new Map<string, number>();
	/** The newest inspection of one name on one node. */
	private readonly inspections = new Map<string, Inspection>();
	/** The entries on the active branch: evidence must be among them. */
	private readonly branch = new Set<unknown>();

	private constructor(private readonly sessionId: string) {}

	/** The launches and assessments this session file records. */
	static read(ctx: Pick<ExtensionContext, "sessionManager">): DelegationRegistry {
		const registry = new DelegationRegistry(
			ctx.sessionManager.getSessionId());
		const entries = ctx.sessionManager.getEntries() as unknown as BranchEntry[];
		for (const entry of ctx.sessionManager.getBranch() as unknown[]) {
			registry.branch.add(entry);
		}
		for (const [at, entry] of entries.entries()) {
			const message = entry.message;
			if (entry.type !== "message" || message?.role !== "toolResult") continue;
			const details = message.details as
				Record<string, unknown> | undefined;
			if (message.toolName === "comms_spawn") registry.launch(details, at);
			if (message.toolName === "comms_reach") {
				registry.inspection(details, at, entry);
			}
			if (message.toolName === DelegationContract.TOOL && !message.isError) {
				registry.receipt(details?.receipt as
					DelegationReceipt | undefined);
			}
		}
		return registry;
	}

	/** Whether an inspection taken after this id's launch proved it gone:
	 *  no live run under that name on that node, and no conversation left.
	 *  A launch whose node is unknown cannot be proved gone from here. */
	gone(agentId: string): boolean {
		const session = this.sessions.get(agentId);
		const launched = this.launchedAt.get(agentId);
		if (!session || session.node === undefined || launched === undefined) {
			return false;
		}
		const seen = this.inspections.get(DelegationRegistry.key(session));
		if (seen === undefined || seen.at <= launched) return false;
		return seen.entry !== undefined && this.branch.has(seen.entry)
			&& seen.run === "inactive" && seen.conversation === "absent";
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

	/** What an agent id was given to do; absent for an unlabelled launch. */
	unit(agentId: string): DelegationUnit | undefined {
		return this.units.get(agentId);
	}

	/** Every session this conversation launched that settled. */
	all(): DelegatedSession[] {
		return [...this.sessions.values()];
	}

	/** The id a unit launches under: the one it has, unless that launch
	 *  failed or the unit asks for a fresh session. */
	/** The id a unit launches under: the one it has, unless that launch
	 *  failed or the unit asks for a fresh session. */
	current(unitId: string): string | undefined {
		return this.given.get(unitId)?.at(-1);
	}

	assign(unitId: string, fresh: boolean): string {
		const given = this.given.get(unitId) ?? [];
		const last = given.at(-1);
		if (last !== undefined && !fresh && !this.failed.has(last)) return last;
		const tag = createHash("sha256").update(this.sessionId)
			.digest("hex").slice(0, 8);
		const base = `${unitId}-${tag}`;
		return given.length === 0 ? base : `${base}-${given.length + 1}`;
	}

	/** One assessment's unit ids, so a later assessment reuses them. */
	private receipt(receipt: DelegationReceipt | undefined): void {
		for (const unit of receipt?.units ?? []) {
			if (!unit.agentId) continue;
			this.units.set(unit.agentId, unit);
			const given = this.given.get(unit.id) ?? [];
			if (!given.includes(unit.agentId)) given.push(unit.agentId);
			this.given.set(unit.id, given);
		}
	}

	/** A launch answer that settled; an uncertain one is not a record, so
	 *  its id stays the one a retry replays. */
	private launch(details: Record<string, unknown> | undefined, at: number): void {
		const answer = details?.answer as {
			status?: string;
			agent?: { agentId?: string; nodeId?: string };
			session?: { name?: string };
		} | undefined;
		const agentId = answer?.agent?.agentId;
		if (!agentId) return;
		if (answer.status === "failed") this.failed.add(agentId);
		this.launchedAt.set(agentId, at);
		if (answer.status !== "spawned") return;
		const node = answer.agent?.nodeId ?? (details?.argv as string[] | undefined)
			?.find((word) => word.startsWith("--at="))
			?.slice("--at=".length);
		this.sessions.set(agentId, {
			agentId,
			name: answer.session?.name ?? agentId,
			...(node ? { node } : {}),
		});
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
		const node = found ? answer.nodeId ?? reach.node : reach.node;
		if (!found) {
			const spellings = canonical ? [canonical]
				: [aim, DelegationRegistry.alias(aim)];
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
		this.forget(DelegationRegistry.alias(name), node, at, entry);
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

	private static alias(name: string): string {
		return name.startsWith("pi-") ? name.slice(3) : `pi-${name}`;
	}

	/** One observation's key: the name, and the node when one is known. */
	private static key(where: { name: string; node?: string }): string {
		return `${where.node ?? ""}\u0000${where.name}`;
	}
}
