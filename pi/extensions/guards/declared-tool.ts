/**
 * pi-daemon — whether a tool is offered to the model.
 *
 * One responsibility: answer whether pi currently declares a tool to the
 * model. A gate owes its way in: a conversation resumed after a reinstall
 * can keep a tool registered but inactive, so gating on that tool would
 * only deadlock. An unreadable active set reads as offered, the answer that
 * keeps the way in reachable.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export class DeclaredTool {
	/** Whether pi offers the tool; an unreadable active set reads as offered. */
	static offered(
		pi: Pick<ExtensionAPI, "getActiveTools">,
		name: string,
	): boolean {
		try {
			const read = pi?.getActiveTools;
			if (typeof read !== "function") return true;
			const active = read.call(pi);
			return !Array.isArray(active) || active.includes(name);
		} catch {
			return true;
		}
	}
}
