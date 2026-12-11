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
import { DelegationRegistry } from "./registry.ts";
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

	/** The decision for one `comms_spawn` call. */
	decide(
		pi: Pick<ExtensionAPI, "getActiveTools">,
		event: ToolCallEvent,
		ctx: Pick<ExtensionContext, "sessionManager" | "getContextUsage">,
	): ToolCallEventResult | undefined {
		if (event.toolName !== "comms_spawn") return undefined;
		if (!this.policy.enabled() || this.policy.spawned()) return undefined;
		if (!DeclaredTool.offered(pi, DelegationContract.TOOL)) return undefined;
		const agentId = (event.input as Record<string, unknown> | undefined)
			?.agentId;
		if (typeof agentId !== "string") return undefined;
		const registry = DelegationRegistry.read(ctx);
		const session = registry.session(agentId);
		if (session) return { block: true, reason: this.contract.duplicate(session) };
		const snapshot = this.ledger.snapshot(ctx);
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
}
