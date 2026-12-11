/**
 * pi-daemon — the agent-comms tool set.
 *
 * Six model-facing tools over the `agent-comms` service: send, wait,
 * replay, acknowledge, spawn and peer list. Each tool owns its schema,
 * its argv and its handler; this class composes them in registration
 * order for the extension entry.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { CommsAcknowledgements } from "./acknowledgements.ts";
import type { CommsCli } from "./client.ts";
import type { CommsDelivery } from "./delivery.ts";
import type { CommsMessageLog } from "./message-log.ts";
import { CommsAckTool } from "./tool-ack.ts";
import { CommsPeersTool } from "./tool-peers.ts";
import { CommsReplayTool } from "./tool-replay.ts";
import { CommsSendTool } from "./tool-send.ts";
import { CommsSpawnTool } from "./tool-spawn.ts";
import { CommsToolIntake } from "./tool-intake.ts";
import { CommsWaitTool } from "./tool-wait.ts";

/** The optional machinery the composition wires in: the background
 *  receiver, the acknowledgement ledger, and the session-state hook the
 *  foreground wait publishes through. */
export interface CommsToolOptions {
	delivery?: CommsDelivery;
	acks?: CommsAcknowledgements;
	/** Publishes "waiting" for a foreground hold; the tool restores. */
	setWaitState?: (waiting: boolean) => void;
	waitUpdateMs?: number;
}

export class CommsTools {
	static readonly SEND = CommsSendTool.NAME;
	static readonly WAIT = CommsWaitTool.NAME;
	static readonly REPLAY = CommsReplayTool.NAME;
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
		const intake = new CommsToolIntake(log, options.delivery);
		this.tools = [
			new CommsSendTool(cli, log),
			new CommsWaitTool(cli, intake, options),
			new CommsReplayTool(cli, intake),
			new CommsAckTool(cli, options),
			new CommsSpawnTool(cli),
			new CommsPeersTool(cli),
		];
	}

	/** Register all six tools with pi. */
	register(pi: ExtensionAPI): void {
		for (const tool of this.tools) tool.register(pi);
	}
}
