/**
 * pi-daemon — the agent-comms tool set.
 *
 * Four model-facing tools over the `agent-comms` service: send, acknowledge,
 * spawn and peer list. Each tool owns its schema, its argv and its handler;
 * this class composes them in registration order for the extension entry.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { CommsAcknowledgements } from "./acknowledgements.ts";
import type { CommsCli } from "./client.ts";
import type { CommsMessageLog } from "./message-log.ts";
import { CommsAckTool } from "./tool-ack.ts";
import { CommsPeersTool } from "./tool-peers.ts";
import { CommsSendTool } from "./tool-send.ts";
import { CommsSpawnTool } from "./tool-spawn.ts";

/** The optional machinery the composition wires in. */
export interface CommsToolOptions {
	/** The acknowledgement ledger and its receive path. */
	acks?: CommsAcknowledgements;
}

export class CommsTools {
	static readonly SEND = CommsSendTool.NAME;
	static readonly ACK = CommsAckTool.NAME;
	static readonly SPAWN = CommsSpawnTool.NAME;
	static readonly PEERS = CommsPeersTool.NAME;

	/** The tools this extension declares reachable while another
	 *  prerequisite is unmet. */
	static readonly ADMITS = [CommsTools.ACK];

	private readonly tools: Array<{ register(pi: ExtensionAPI): void }>;

	constructor(
		cli: CommsCli,
		log: CommsMessageLog,
		options: CommsToolOptions = {},
	) {
		this.tools = [
			new CommsSendTool(cli, log),
			new CommsAckTool(cli, options),
			new CommsSpawnTool(cli),
			new CommsPeersTool(cli),
		];
	}

	/** Register all four tools with pi. */
	register(pi: ExtensionAPI): void {
		for (const tool of this.tools) tool.register(pi);
	}
}
