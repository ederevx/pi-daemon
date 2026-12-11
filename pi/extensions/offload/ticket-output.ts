/** pi-daemon — reading a ticket's whole output in bounded chunks. */

import type { OutputSource } from "../tickets/ticket-stream.ts";

export class TicketOutput {
	private static readonly MAX_CHUNKS = 256;

	static async all(
		source: OutputSource,
		id: string,
		signal?: AbortSignal,
	): Promise<string> {
		const parts: Buffer[] = [];
		let offset = 0;
		for (let i = 0; i < TicketOutput.MAX_CHUNKS; i++) {
			const { data, next } = await source.outputFrom(id, offset, signal);
			if (data.length === 0) break;
			parts.push(data);
			offset = next;
		}
		return Buffer.concat(parts).toString("utf8");
	}
}
