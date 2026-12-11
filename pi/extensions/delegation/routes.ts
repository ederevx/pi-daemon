/**
 * pi-daemon — the delegation routes.
 *
 * One responsibility: say how each unit of an assessment is reached, and
 * which other sessions and unstarted units this conversation still has.
 */

import { DelegationContract } from "./contract.ts";
import type { DelegationReceipt, DelegationUnit } from "./ledger.ts";
import type { DelegatedSession, DelegationRegistry } from "./registry.ts";

export class DelegationRoutes {
	/** How to reach one recorded session, for a live one or a stopped one. */
	static reach(session: DelegatedSession): string {
		const node = session.node ? `, node "${session.node}"` : "";
		return `comms_reach action "open", name "${session.name}"${node}; ` +
			`then comms_send to "${session.agentId}"${node}.`;
	}

	/** Assignments, then other sessions, then units that never started. */
	render(
		receipt: DelegationReceipt,
		previous: DelegationReceipt | undefined,
		registry: DelegationRegistry,
	): string {
		const named = new Set(receipt.units.map((unit) => unit.agentId));
		const lines = [
			...receipt.units.flatMap((unit) => this.assignment(unit, registry)),
			...registry.all().flatMap((session) =>
				named.has(session.agentId) ? [] : [this.other(session, registry)]),
			...(previous?.units ?? []).flatMap(({ id, agentId }) =>
				agentId && !named.has(agentId) && !registry.session(agentId)
					? [`- never started: ${id}.`] : []),
		];
		return lines.length === 0 ? "" : ["Sessions:", ...lines].join("\n");
	}

	/** One assigned unit's route; a kept unit has none. */
	private assignment(
		{ id, agentId }: DelegationUnit,
		registry: DelegationRegistry,
	): string[] {
		if (!agentId) return [];
		const session = registry.session(agentId);
		if (session?.report !== undefined && session.stop?.state !== "ended") {
			return [`- ${id}: close. ${DelegationContract.closeInstruction(session)}`];
		}
		return [session
			? `- ${id}: reuse. ${DelegationRoutes.reach(session)} ` +
				DelegationContract.CLOSING
			: `- ${id}: spawn. comms_spawn with agentId and requestId ` +
				`both "${agentId}".`];
	}

	/** One session this assessment did not name. */
	private other(
		session: DelegatedSession,
		registry: DelegationRegistry,
	): string {
		if (session.report !== undefined && session.stop?.state !== "ended") {
			return `- also yours: ${session.agentId}. ` +
				DelegationContract.closeInstruction(session);
		}
		const unit = registry.unit(session.agentId);
		return `- also yours: ${session.agentId}` + (unit
			? ` (unit ${unit.id}: ${unit.work})` +
				". If it fits this work, call again with its unit id."
			: ".");
	}
}
