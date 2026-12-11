/**
 * pi-daemon — the pending completion resolver.
 *
 * One responsibility: turn a producer's pending payload into the operation
 * it names, wait in bounded chunks until that operation is terminal, and
 * hand its real output to the result formatter.
 */

import type { TicketClient } from "../offload/ticket-client.ts";
import type { Ticket } from "../offload/ticket-record.ts";
import { TicketOutcome } from "../tickets/ticket-state.ts";
import { COMPLETION_VERSION } from "./protocol.ts";
import { ToolCompletionResult, type CompletionResult } from "./result.ts";

/** The resolver's parameters: the version and the producer's opaque payload. */
export interface CompletionParams {
	version: number;
	payload: unknown;
}

/** The only ticket-client operations the resolver needs. */
export type CompletionTicketClient = Pick<TicketClient, "wait" | "outputAll">;

export class ToolCompletionResolver {
	constructor(
		private readonly client: CompletionTicketClient,
		private readonly waitSeconds: number,
	) {}

	/** Block for the operation, then report its output and its own status. */
	async execute(
		params: CompletionParams,
		signal?: AbortSignal,
	): Promise<CompletionResult> {
		if (params?.version !== COMPLETION_VERSION) {
			throw new Error(
				`tool_completion: unsupported completion version ` +
					`${String(params?.version)}; this resolver speaks ` +
					`${COMPLETION_VERSION}.`,
			);
		}
		const id = ToolCompletionResolver.ticketOf(params.payload);
		if (id === undefined) {
			throw new Error(
				"tool_completion: the payload names no operation to resolve.",
			);
		}
		const ticket = await this.settled(id, signal);
		const output = await this.client.outputAll(id, signal);
		return ToolCompletionResult.format(ticket, output);
	}

	/** Wait in bounded chunks until the ticket leaves `running`; a wait that
	 *  outlives its chunk simply asks again, so no chunk is a deadline. */
	private async settled(id: string, signal?: AbortSignal): Promise<Ticket> {
		let ticket = await this.client.wait(id, this.waitSeconds, signal);
		while (TicketOutcome.isRunning(ticket.status)) {
			signal?.throwIfAborted();
			ticket = await this.client.wait(id, this.waitSeconds, signal);
		}
		return ticket;
	}

	/** The producer's payload shape: an operation id it owns. */
	private static ticketOf(payload: unknown): string | undefined {
		if (payload === null || typeof payload !== "object") return undefined;
		const id = (payload as { ticket?: unknown }).ticket;
		return typeof id === "string" && id !== "" ? id : undefined;
	}
}
