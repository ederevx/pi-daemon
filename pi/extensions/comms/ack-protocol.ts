/**
 * pi-daemon — the acknowledgement marker and its reserved payload.
 *
 * A delivered envelope is answered with one message whose kind and exact
 * payload shape are fixed here, so ordinary application mail cannot become
 * exempt merely by saying "ack".
 */

import type { CommsEnvelope } from "./protocol.ts";

export const ACK_KIND = "ack";
export const ACK_TYPE = "pi-agent-comms-ack";
export const ACK_VERSION = 1;

export class CommsAckProtocol {
	static readonly KIND = ACK_KIND;
	static readonly TYPE = ACK_TYPE;
	static readonly VERSION = ACK_VERSION;

	/** The one reply every delivered application envelope is answered with. */
	static reply(messageId: string): Record<string, unknown> {
		return {
			type: CommsAckProtocol.TYPE,
			version: CommsAckProtocol.VERSION,
			messageId,
		};
	}

	/** The protocol acknowledgement test: reserved kind plus the exact
	 *  payload shape. */
	static matches(envelope: CommsEnvelope): boolean {
		if (envelope.kind !== CommsAckProtocol.KIND || !envelope.payload ||
				typeof envelope.payload !== "object") return false;
		const payload = envelope.payload as Record<string, unknown>;
		return payload.type === CommsAckProtocol.TYPE &&
			payload.version === CommsAckProtocol.VERSION &&
			typeof payload.messageId === "string";
	}
}
