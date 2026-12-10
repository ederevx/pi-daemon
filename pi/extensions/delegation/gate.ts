/**
 * pi-daemon — the delegation gate.
 *
 * One responsibility: refuse implementation work until the session has
 * assessed delegation, and again once the work has outgrown that
 * assessment. It reads the branch through the ledger, so it holds no state
 * of its own; it admits every declared escape and never blocks while its
 * own tool is not offered to the model, because a gate with no reachable
 * way in only deadlocks.
 */

import type {
	ExtensionAPI,
	ExtensionContext,
	ToolCallEvent,
	ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";

import { DeclaredTool } from "../guards/declared-tool.ts";
import { ToolGateEscapes } from "../guards/tool-gate-escapes.ts";
import type { DelegationPolicy } from "../settings/delegation-policy.ts";
import { DelegationContract } from "./contract.ts";
import type { DelegationLedger } from "./ledger.ts";
import type { TaskSizer } from "./task-size.ts";

export class DelegationGate {
	/** pi's built-in mutation and process tools. */
	private static readonly GATED = new Set([
		"edit", "write", "bash", "powershell",
	]);

	constructor(
		private readonly policy: Pick<DelegationPolicy, "enabled" | "spawned">,
		private readonly ledger: DelegationLedger,
		private readonly sizer: TaskSizer,
		private readonly contract: DelegationContract,
	) {}

	/** Register the gate with pi. */
	register(pi: ExtensionAPI): void {
		pi.on("tool_call", (event, ctx) => this.decide(pi, event, ctx));
	}

	/** The gate decision for one call. */
	decide(
		pi: Pick<ExtensionAPI, "getAllTools" | "getActiveTools">,
		event: ToolCallEvent,
		ctx: Pick<ExtensionContext, "sessionManager" | "getContextUsage">,
	): ToolCallEventResult | undefined {
		const name = String(event.toolName ?? "");
		if (!this.gates(name, event)) return undefined;
		if (!this.policy.enabled() || this.policy.spawned()) return undefined;
		if (ToolGateEscapes.admits(pi, name)) return undefined;
		if (!DeclaredTool.offered(pi, DelegationContract.TOOL)) return undefined;
		const snapshot = this.ledger.snapshot(ctx);
		const size = this.sizer.measure(ctx, snapshot);
		if (snapshot.receipt && !size.outgrown) return undefined;
		return {
			block: true,
			reason: this.contract.gateDenial(
				name, size, snapshot.receipt !== undefined),
		};
	}

	/** Whether this call is implementation work. */
	private gates(name: string, event: ToolCallEvent): boolean {
		if (DelegationGate.GATED.has(name)) return true;
		return name === "daemon_tasks"
			&& (event.input as Record<string, unknown> | undefined)?.action
				=== "submit";
	}
}
