/** pi-daemon — the canonical ids for one ticket call: `ids` when
 *  non-empty, else `[id]`, deduped in order and capped so the per-tick
 *  fan-out stays bounded. */

export class TicketIds {
	/** The most tickets one call may block on: each waits on its own
	 *  stream and the view shares a fixed line budget between them. */
	static readonly MAX = 8;

	static of(params: { id?: string; ids?: string[] }): string[] {
		const raw = params.ids && params.ids.length > 0
			? params.ids
			: (params.id ? [params.id] : []);
		const seen = new Set<string>();
		const ids: string[] = [];
		for (const id of raw) {
			if (seen.has(id)) continue;
			seen.add(id);
			ids.push(id);
		}
		if (ids.length === 0) throw new Error("a ticket id or ids is required");
		if (ids.length > TicketIds.MAX) {
			throw new Error(`at most ${TicketIds.MAX} ticket ids per call`);
		}
		return ids;
	}
}
