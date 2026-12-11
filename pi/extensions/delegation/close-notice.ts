/**
 * pi-daemon — the one closing notice a reported launch earns.
 *
 * One responsibility: at a completed turn boundary, write one persisted,
 * actionable notice for each reported launch whose close is not confirmed,
 * and ask for the continuation that lets the parent act. The notice is the
 * deduplication marker: once it is on the file, the launch is never noticed
 * again, whatever happens to the close afterwards.
 */

import type {
	ExtensionAPI,
	ExtensionContext,
	TurnEndEvent,
	TurnEndEventResult,
} from "@earendil-works/pi-coding-agent";

import type { DelegationPolicy } from "../settings/delegation-policy.ts";
import { DelegationContract } from "./contract.ts";
import { DelegationRegistry } from "./registry.ts";

export class DelegationCloseNotice {
	constructor(
		private readonly policy: Pick<DelegationPolicy, "enabled" | "spawned">,
	) {}

	/** Register the turn boundary that carries the notice. */
	register(pi: ExtensionAPI): void {
		pi.on("turn_end", (event, ctx) => this.notice(event, ctx));
	}

	/** The drafts for the launches still awaiting a close, once each. */
	private notice(
		event: TurnEndEvent,
		ctx: ExtensionContext,
	): TurnEndEventResult | undefined {
		if (!this.policy.enabled() || this.policy.spawned()) return undefined;
		if (event.outcome !== "completed") return undefined;
		const open = DelegationRegistry.read(ctx).awaitingClose()
			.filter((session) => session.noticeAt === undefined);
		if (open.length === 0) return undefined;
		return {
			entries: [...event.entries, ...open.map((session) => ({
				type: "custom_message" as const,
				customType: DelegationContract.CLOSE_NOTICE,
				content: DelegationContract.closeInstruction(session),
				display: true,
				details: { agentId: session.agentId },
			}))],
			continue: true,
		};
	}
}
