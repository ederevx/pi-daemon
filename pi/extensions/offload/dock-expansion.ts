/** pi-daemon — the one expanded ticket and the output cached for it. */

import type { TicketClient } from "./ticket-client.ts";

export class DockExpansion {
	private id: string | null = null;
	private readonly outputs = new Map<string, string>();

	constructor(
		private readonly client: Pick<TicketClient, "outputAll">,
		private readonly loaded: () => void,
		private readonly failed: () => void,
	) {}

	isOpen(id: string): boolean {
		return this.id === id;
	}

	output(id: string): string | undefined {
		return this.outputs.get(id);
	}

	toggle(id: string): void {
		this.id = this.id === id ? null : id;
		if (this.id === null || this.outputs.has(id)) return;
		// Cache the full output once; the expanded view reads it from the
		// cache on every render.
		void this.client.outputAll(id).then((output) => {
			this.outputs.set(id, output);
			this.loaded();
		}).catch(() => this.failed());
	}
}
