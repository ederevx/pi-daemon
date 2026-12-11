/**
 * pi-daemon — reuse before launch.
 *
 * One responsibility: admit one `comms_spawn`. A launch is admitted only as a
 * unit of the accepted split: its agent id is the one the current receipt
 * assigned, or the id a retry replays. A launched id is refused as a
 * duplicate, an id no receipt assigned is refused as unassigned, and a
 * receipt the work has outgrown is refused until the session assesses again.
 * A refusal always names the session or the call that clears it, and
 * `pre_delegation` stays reachable in every case.
 */

import type {
	ExtensionAPI,
	ExtensionContext,
	ToolCallEvent,
	ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";

import { DeclaredTool } from "../guards/declared-tool.ts";
import type { DelegationPolicy } from "../settings/delegation-policy.ts";
import { DelegationContract } from "./contract.ts";
import type { DelegationLedger } from "./ledger.ts";
import { DelegationRegistry, type DelegatedSession } from "./registry.ts";
import type { TaskSizer } from "./task-size.ts";

export class ReuseGate {
	constructor(
		private readonly policy: Pick<DelegationPolicy, "enabled" | "spawned">,
		private readonly contract: DelegationContract,
		private readonly ledger: DelegationLedger,
		private readonly sizer: TaskSizer,
	) {}

	/** Register the gate with pi. */
	register(pi: ExtensionAPI): void {
		pi.on("tool_call", (event, ctx) => this.decide(pi, event, ctx));
	}

	/** The decision for one spawn, or a continuation of a reported launch. */
	decide(
		pi: Pick<ExtensionAPI, "getActiveTools">,
		event: ToolCallEvent,
		ctx: Pick<ExtensionContext, "sessionManager" | "getContextUsage">,
	): ToolCallEventResult | undefined {
		if (event.toolName !== "comms_spawn"
			&& event.toolName !== "comms_send"
			&& event.toolName !== "comms_reach") return undefined;
		if (!this.policy.enabled()) return undefined;
		if (!DeclaredTool.offered(pi, DelegationContract.TOOL)) return undefined;
		const input = event.input as Record<string, unknown> | undefined;
		const registry = DelegationRegistry.read(ctx);
		const owed = this.owed(event.toolName, input, registry, ctx);
		if (owed !== undefined) return owed;
		// A session comms_spawn started carries no receipt of its own: it owes
		// every launch it made a close, and is otherwise left unassessed.
		if (this.policy.spawned()) return undefined;
		if (event.toolName === "comms_spawn") {
			return this.spawn(input?.agentId, registry, ctx);
		}
		return undefined;
	}

	/** The close a call still owes for a launch that already reported. */
	private owed(
		name: string,
		input: Record<string, unknown> | undefined,
		registry: DelegationRegistry,
		ctx: Pick<ExtensionContext, "sessionManager" | "getContextUsage">,
	): ToolCallEventResult | undefined {
		if (name === "comms_spawn") {
			const agentId = input?.agentId;
			if (typeof agentId !== "string") return undefined;
			const unit = this.ledger.snapshot(ctx).receipt?.units
				.find((candidate) => candidate.agentId === agentId)?.id;
			const open = registry.awaitingClose()
				.filter((session) => session.agentId === agentId
					|| (unit !== undefined && session.unit === unit));
			return open.length === 0 ? undefined : this.close(open);
		}
		if (name === "comms_reach" && (input?.action ?? "open") !== "open") {
			return undefined;
		}
		const node = input?.node ?? input?.at;
		return name === "comms_send"
			? this.continuation(input?.to, node, registry, "send")
			: this.continuation(input?.name, node, registry, "reach");
	}

	/** One launch, admitted only as a unit of the accepted split. */
	private spawn(
		agentId: unknown,
		registry: DelegationRegistry,
		ctx: Pick<ExtensionContext, "sessionManager" | "getContextUsage">,
	): ToolCallEventResult | undefined {
		if (typeof agentId !== "string") return undefined;
		const snapshot = this.ledger.snapshot(ctx);
		const session = registry.session(agentId);
		if (session) return { block: true, reason: this.contract.duplicate(session) };
		if (!snapshot.receipt) {
			return { block: true, reason: this.contract.unassigned(agentId) };
		}
		if (this.sizer.measure(ctx, snapshot).outgrown) {
			return { block: true, reason: this.contract.reassess() };
		}
		const assigned = snapshot.receipt.decision === "split"
			&& snapshot.receipt.units.some((unit) => unit.agentId === agentId);
		return assigned
			? undefined
			: { block: true, reason: this.contract.unassigned(agentId) };
	}

	/** A send or open aimed at a reported launch still awaiting its close. */
	private continuation(
		target: unknown,
		node: unknown,
		registry: DelegationRegistry,
		kind: "send" | "reach",
	): ToolCallEventResult | undefined {
		if (typeof target !== "string" || target.trim() === "") return undefined;
		const at = typeof node === "string" ? node : undefined;
		const session = kind === "send"
			? registry.sentTo(target, at)
			: registry.named(target.trim(), at);
		if (session?.report === undefined || session.stop?.state === "ended") {
			return undefined;
		}
		return this.close([session]);
	}

	/** The refusal that names the one close still owed. */
	private close(
		sessions: readonly DelegatedSession[],
	): ToolCallEventResult {
		return {
			block: true,
			reason: sessions.map((session) =>
				DelegationContract.closeInstruction(session)).join("\n"),
		};
	}
}
