/**
 * pi-daemon — the TUI renderer for agent-comms branch entries.
 *
 * One dim line per direction, expandable to the full payload and the
 * identifiers the entry carries. Non-TUI embedding hosts that do not
 * register entry renderers keep serving the branch without it.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { COMMS_LOG } from "./branch-log.ts";
import { CommsMailText } from "./mail-text.ts";
import type { CommsAddress } from "./protocol.ts";

export class CommsLogRenderer {
	constructor(private readonly previewChars: number) {}

	register(pi: ExtensionAPI): void {
		if (typeof pi.registerEntryRenderer !== "function") return;
		pi.registerEntryRenderer(COMMS_LOG, (entry, options, theme) => {
			const data = entry.data as {
				direction?: "sent" | "received";
				from?: CommsAddress;
				to?: CommsAddress;
				kind?: string;
				preview?: string;
				payload?: unknown;
				requestId?: string;
				messageId?: string;
				sequence?: number;
				status?: string;
			} | undefined;
			const sent = data?.direction === "sent";
			const arrow = sent ? "->" : "<-";
			const peer = sent ? data?.to : data?.from;
			const head = `[agent-comms] ${arrow} ` +
				`${CommsMailText.address(peer)} (${data?.kind ?? "text"})`;
			if (options.expanded) {
				const lines = [
					theme.fg("dim", head +
						(data?.status ? ` (${data.status})` : "")),
					theme.fg("dim", CommsMailText.identifiers(data)),
				];
				for (const line of CommsMailText.payload(data?.payload)
					.split("\n")) {
					lines.push(theme.fg("dim", `  ${line}`));
				}
				return { render: () => lines, invalidate() {} };
			}
			const preview = data?.preview ??
				CommsMailText.preview(data?.payload, this.previewChars);
			return {
				render: () => [theme.fg("dim", `${head}: ${preview}`)],
				invalidate() {},
			};
		});
	}
}
