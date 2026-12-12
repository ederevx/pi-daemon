/**
 * pi-daemon — the reserved progress envelope.
 *
 * A peer's routine progress belongs in the wait that is watching it, not in
 * the mailbox: ordinary application mail steers the receiver and owes an
 * acknowledgement, which would end the hold at the first progress line.
 * This kind and its exact payload are the one exception, fixed here the way
 * the acknowledgement marker is, so a message merely claiming to be
 * progress stays ordinary mail.
 */

import type { CommsAddress, CommsEnvelope } from "./protocol.ts";

export const PROGRESS_KIND = "progress";
export const PROGRESS_TYPE = "pi-agent-comms-progress";
export const PROGRESS_VERSION = 1;

/** The payload a peer sends as progress. */
export interface CommsProgress {
	type: typeof PROGRESS_TYPE;
	version: typeof PROGRESS_VERSION;
	text: string;
}

/** One progress line, as the wait watching that peer renders it. */
export interface CommsProgressNotice {
	messageId: string;
	from: CommsAddress;
	text: string;
}

export class CommsProgressProtocol {
	static readonly KIND = PROGRESS_KIND;
	static readonly TYPE = PROGRESS_TYPE;
	static readonly VERSION = PROGRESS_VERSION;

	/** The reserved payload for one progress line. */
	static payload(text: string): CommsProgress {
		return {
			type: CommsProgressProtocol.TYPE,
			version: CommsProgressProtocol.VERSION,
			text,
		};
	}

	/** The reserved progress test: reserved kind plus the exact payload
	 *  shape, with no field a later reader would have to guess at. */
	static read(envelope: CommsEnvelope): CommsProgress | undefined {
		if (envelope.kind !== CommsProgressProtocol.KIND) return;
		const payload = envelope.payload;
		if (!payload || typeof payload !== "object" ||
				Array.isArray(payload)) return;
		const value = payload as Record<string, unknown>;
		if (value.type !== CommsProgressProtocol.TYPE ||
				value.version !== CommsProgressProtocol.VERSION ||
				typeof value.text !== "string" ||
				!value.text.trim() ||
				Object.keys(value).length !== 3) return;
		return value as unknown as CommsProgress;
	}

	/** One notice for the wait watching the peer that sent `envelope`. */
	static notice(envelope: CommsEnvelope,
		progress: CommsProgress): CommsProgressNotice {
		return {
			messageId: envelope.messageId,
			from: envelope.from,
			text: progress.text,
		};
	}
}
