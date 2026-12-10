/**
 * pi-daemon — the `pre_delegation` assessment tool.
 *
 * One responsibility: evaluate one assessment, refuse the ones that
 * contradict themselves or the measurement, and record the rest as a
 * receipt on the session branch, where the gate and the next assessment
 * read it. The first assessment on a branch returns the contract.
 */

import type {
	AgentToolResult,
	ExtensionAPI,
	ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { ToolGateEscapes } from "../guards/tool-gate-escapes.ts";
import {
	DelegationContract,
	type DelegationRequest,
	type DelegationUnitRequest,
} from "./contract.ts";
import type { DelegationLedger, DelegationReceipt } from "./ledger.ts";
import { DelegationRegistry } from "./registry.ts";
import type { TaskSizer } from "./task-size.ts";

/** The receipt this call recorded, when it stood. */
export interface DelegationDetails {
	receipt?: DelegationReceipt;
}

/** The parameters the model supplies for one assessment. */
interface DelegationParams {
	acknowledge: true;
	decision: "split" | "keep";
	units: DelegationUnitRequest[];
	exemption?: string;
	reason: string;
}

export class PreDelegationTool {
	constructor(
		private readonly ledger: DelegationLedger,
		private readonly sizer: TaskSizer,
		private readonly contract: DelegationContract,
	) {}

	/** Register the tool and its escape declaration. */
	register(pi: ExtensionAPI): void {
		pi.registerTool({
			name: DelegationContract.TOOL,
			label: "pre delegation",
			description:
				"Call before implementation work to state whether the task is " +
				"split across spawned agents or kept here. List every " +
				"independently bounded unit; two or more are split with " +
				"comms_spawn unless an exemption applies. The first call " +
				"returns the delegation contract; call again when the gate " +
				"asks or the task changes.",
			parameters: Type.Object({
				acknowledge: Type.Literal(true, {
					description:
						"You will assess every task for delegation, and keep " +
						"integration and validation in this session.",
				}),
				decision: Type.Union([
					Type.Literal("split"),
					Type.Literal("keep"),
				], {
					description: "Split across spawned agents, or keep the work here.",
				}),
				units: Type.Array(Type.Object({
					id: Type.String({
						pattern: "^[a-z][a-z0-9-]{0,39}$",
						description: "A short name; keep it for the same work later.",
					}),
					work: Type.String({ minLength: 1, description: "One line." }),
					fresh: Type.Optional(Type.String({
						minLength: 1,
						description:
							"Why this unit's recorded session cannot serve: it is gone, " +
							"or the work must be independent of it.",
					})),
				}), {
					minItems: 1,
					description: "Every independently bounded unit of the task.",
				}),
				exemption: Type.Optional(Type.Union([
					Type.Literal("explicit-instructions"),
					Type.Literal("sensitive"),
					Type.Literal("integration"),
					Type.Literal("unavailable"),
				], {
					description:
						"Why several units, or work past the size band, stay here.",
				})),
				reason: Type.String({ minLength: 1, description: "One line." }),
			}),
			annotations: {
				readOnlyHint: true,
				[ToolGateEscapes.KEY]: {
					version: ToolGateEscapes.VERSION,
					admits: [DelegationContract.TOOL],
				},
			},
			exposure: "model-only",
			execute: async (
				toolCallId: string,
				params: DelegationParams,
				_signal,
				_update,
				ctx: ExtensionToolContext,
			) => this.assess(toolCallId, params, ctx),
		});
	}

	/** Record one assessment, or refuse it with its reason. */
	private assess(
		toolCallId: string,
		params: DelegationParams,
		ctx: ExtensionToolContext,
	): AgentToolResult<DelegationDetails> {
		if (toolCallId.includes("/")) {
			throw new Error("pre_delegation must be called directly; a nested " +
				"call leaves no result on the branch the gate reads.");
		}
		const request: DelegationRequest = {
			...params,
			units: params.units
				.map((unit) => ({
					id: unit.id.trim(),
					work: unit.work.trim(),
					...(unit.fresh ? { fresh: unit.fresh } : {}),
				}))
				.filter((unit) => unit.work !== ""),
		};
		const snapshot = this.ledger.snapshot(ctx);
		const size = this.sizer.measure(ctx, snapshot);
		const registry = DelegationRegistry.read(ctx);
		const refusal = this.contract.refusal(request, size, registry);
		if (refusal !== undefined) {
			return {
				content: [{ type: "text", text: refusal }],
				isError: true,
				details: {},
			};
		}
		const receipt: DelegationReceipt = {
			version: DelegationContract.VERSION,
			decision: request.decision,
			units: request.units.map((unit) => ({
				id: unit.id,
				work: unit.work,
				...(request.decision === "split"
					? { agentId: registry.assign(unit.id, unit.fresh !== undefined) }
					: {}),
			})),
			...(request.exemption ? { exemption: request.exemption } : {}),
			reason: request.reason,
			...(size.reading ? { reading: size.reading } : {}),
		};
		const text = [
			this.contract.recorded(receipt, size),
			this.contract.routes(receipt, snapshot.receipt, registry),
			...(snapshot.receipt ? [] : [this.contract.catalog()]),
		].filter(Boolean).join("\n\n");
		return {
			content: [{ type: "text", text }],
			details: { receipt },
		};
	}
}
