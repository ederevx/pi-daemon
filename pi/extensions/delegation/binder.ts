/**
 * pi-daemon — the delegation binder.
 *
 * One responsibility: turn an accepted assessment into its receipt, with
 * the agent id each unit of a split launches under.
 */

import { createHash } from "node:crypto";

import { DelegationContract } from "./contract.ts";
import type { DelegationRequest, DelegationUnitRequest } from "./contract.ts";
import type { DelegationReceipt } from "./ledger.ts";
import type { DelegationRegistry } from "./registry.ts";
import type { TaskSize } from "./task-size.ts";

export class DelegationBinder {
	/** The receipt one accepted assessment records. */
	receipt(
		request: DelegationRequest,
		size: Pick<TaskSize, "reading">,
		registry: DelegationRegistry,
	): DelegationReceipt {
		return {
			version: DelegationContract.VERSION,
			decision: request.decision,
			units: request.units.map((unit) => ({
				id: unit.id,
				work: unit.work,
				...(request.decision === "split"
					? { agentId: this.agentId(unit, registry) } : {}),
				...(unit.fresh ? { fresh: unit.fresh } : {}),
				...(unit.independenceReason
					? { independenceReason: unit.independenceReason } : {}),
			})),
			...(request.exemption ? { exemption: request.exemption } : {}),
			reason: request.reason,
			...(size.reading ? { reading: size.reading } : {}),
		};
	}

	/** The id a unit launches under: the one it has, unless that launch
	 *  failed or the unit asks for a fresh session. */
	private agentId(
		unit: DelegationUnitRequest,
		registry: DelegationRegistry,
	): string {
		const given = registry.ids(unit.id);
		const last = given.at(-1);
		if (last !== undefined && unit.fresh === undefined
			&& !registry.failed(last)) return last;
		const tag = createHash("sha256").update(registry.sessionId)
			.digest("hex").slice(0, 8);
		const base = `${unit.id}-${tag}`;
		return given.length === 0 ? base : `${base}-${given.length + 1}`;
	}
}
