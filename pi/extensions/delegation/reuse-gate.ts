/**
 * pi-daemon — reuse before launch.
 *
 * One responsibility: refuse a `comms_spawn` whose agent id this
 * conversation already launched, because that id names one session that
 * still holds the unit's context. Every other launch passes: a new unit, an
 * unlabelled launch, and one whose launch failed. A refusal always names
 * the session and the two calls that reach it, and `pre_delegation` stays
 * reachable for a unit whose session is gone.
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
import { DelegationRegistry } from "./registry.ts";

export class ReuseGate {
	constructor(
		private readonly policy: Pick<DelegationPolicy, "enabled" | "spawned">,
		private readonly contract: DelegationContract,
	) {}

	/** Register the gate with pi. */
	register(pi: ExtensionAPI): void {
		pi.on("tool_call", (event, ctx) => this.decide(pi, event, ctx));
	}

	/** The decision for one `comms_spawn` call. */
	decide(
		pi: Pick<ExtensionAPI, "getActiveTools">,
		event: ToolCallEvent,
		ctx: Pick<ExtensionContext, "sessionManager">,
	): ToolCallEventResult | undefined {
		if (event.toolName !== "comms_spawn") return undefined;
		if (!this.policy.enabled() || this.policy.spawned()) return undefined;
		if (!DeclaredTool.offered(pi, DelegationContract.TOOL)) return undefined;
		const agentId = (event.input as Record<string, unknown> | undefined)
			?.agentId;
		if (typeof agentId !== "string") return undefined;
		const session = DelegationRegistry.read(ctx).session(agentId);
		return session
			? { block: true, reason: this.contract.duplicate(session) }
			: undefined;
	}
}
