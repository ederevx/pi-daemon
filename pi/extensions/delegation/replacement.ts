/**
 * pi-daemon — replacing a unit's session.
 *
 * One responsibility: judge whether a unit may leave its recorded session
 * for a fresh one. A gone claim needs an inspection on this branch, taken
 * after the launch, on the launch's own node, that found no run and no
 * conversation; an independent audit needs its reason.
 */

import type { DelegationRequest, DelegationUnitRequest } from "./contract.ts";
import type { DelegationRegistry } from "./registry.ts";

export class DelegationReplacement {
	/** The only reasons a unit may replace its recorded session. */
	static readonly REASONS = ["gone", "independent-audit"] as const;

	/** Why a replacement claim is not allowed, or undefined when all stand. */
	refusal(
		request: DelegationRequest,
		registry: DelegationRegistry,
	): string | undefined {
		for (const unit of request.units) {
			const fault = this.fault(unit, registry);
			if (fault !== undefined) return fault;
		}
		return undefined;
	}

	/** Why one unit's claim is not allowed. */
	private fault(
		unit: DelegationUnitRequest,
		registry: DelegationRegistry,
	): string | undefined {
		if (unit.fresh === undefined) {
			return unit.independenceReason === undefined ? undefined
				: `pre_delegation: ${unit.id} gives an independence reason ` +
					"without asking for a fresh session: name fresh " +
					"\"independent-audit\".";
		}
		if (unit.fresh === "independent-audit") {
			return unit.independenceReason?.trim() ? undefined
				: `pre_delegation: ${unit.id} asks for an independent audit, so ` +
					"it needs independenceReason: what the work must not learn from " +
					"the session it replaces.";
		}
		if (unit.independenceReason !== undefined) {
			return `pre_delegation: ${unit.id} asks for a gone session, not an ` +
				"independent one; drop independenceReason.";
		}
		const agentId = registry.current(unit.id);
		if (agentId !== undefined && this.gone(agentId, registry)) return undefined;
		const session = agentId === undefined ? undefined
			: registry.session(agentId);
		return `pre_delegation: ${unit.id} claims its session is gone, but no ` +
			"inspection after its launch showed it inactive with no " +
			"conversation. Call comms_reach action \"inspect\" on " +
			`${session ? `name "${session.name}"` : "the unit's session"} and ` +
			"repeat with fresh: gone.";
	}

	/** Whether an inspection taken after this id's launch proved it gone:
	 *  no live run under that name on that node, and no conversation left.
	 *  A launch whose node is unknown cannot be proved gone from here. */
	private gone(agentId: string, registry: DelegationRegistry): boolean {
		const session = registry.session(agentId);
		const launched = registry.launchedAt(agentId);
		if (!session || session.node === undefined || launched === undefined) {
			return false;
		}
		const seen = registry.inspectionOf(session);
		if (seen === undefined || seen.at <= launched) return false;
		return seen.entry !== undefined && registry.onBranch(seen.entry)
			&& seen.run === "inactive" && seen.conversation === "absent";
	}
}

export type FreshReason = (typeof DelegationReplacement.REASONS)[number];
