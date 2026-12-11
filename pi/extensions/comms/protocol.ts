/**
 * pi-daemon — the agent-comms tool contract.
 *
 * The request shapes and envelope vocabulary the tools and the service
 * share. The argv each tool produces, the CLI's exit vocabulary, and the
 * acknowledgement marker have their own owners and are re-exported here
 * for the callers that name this contract.
 */

import { CommsAckProtocol } from "./ack-protocol.ts";

export { CommsArgv } from "./argv.ts";
export { CommsExit } from "./exit.ts";
export const ACK_KIND = CommsAckProtocol.KIND;
export const ACK_TYPE = CommsAckProtocol.TYPE;
export const ACK_VERSION = CommsAckProtocol.VERSION;

/** A mailbox address, as the service writes it on every envelope. */
export interface CommsAddress {
	/** The owning node; empty for this node's own agents. */
	nodeId?: string;
	agentId: string;
}

/** One envelope as a page carries it. Every field of the service's
 *  projection is kept, so a field added later is not lost by this
 *  reader. */
export interface CommsEnvelope {
	messageId: string;
	from: CommsAddress;
	to: CommsAddress;
	sequence: number;
	kind: string;
	payload: unknown;
	[key: string]: unknown;
}

/** `comms_send`: one direct message. */
export interface CommsSendParams {
	to: string;
	payload: unknown;
	/** The recipient's node. */
	node?: string;
	/** Run the send where that peer is, as this agent. */
	at?: string;
	kind?: string;
	requestId?: string;
}

/** `comms_wait`: hold for mail, bounded by the service's own timeout. */
export interface CommsWaitParams {
	after?: number;
	limit?: number;
	timeoutMs?: number;
	/** Wait on the mailbox kept for this agent there, not here. */
	node?: string;
}

/** `comms_replay`: read the mailbox from a cursor, or every page. */
export interface CommsReplayParams {
	after?: number;
	limit?: number;
	all?: boolean;
	/** Read the mailbox kept for this agent there, not here. */
	node?: string;
}

/** `comms_ack`: acknowledge delivered mail. */
export interface CommsAckParams {
	messageIds: string[];
	/** Acknowledge mail in the mailbox kept for this agent there. */
	node?: string;
}

/** `comms_spawn`: launch another agent through the daemon's launcher, on
 *  an explicit argv or on one task inside a fresh `pi`. */
export interface CommsSpawnParams {
	/** The name the launched session and its agent bind. */
	agentId: string;
	requestId?: string;
	dir: string;
	argv?: string[];
	task?: string;
	/** Launch where that peer is; `dir` is then that node's own path. */
	node?: string;
}

/** `peers`: the peers this node is configured to reach. */
export interface CommsPeersParams {
	/** List the peers that node is configured to reach. */
	node?: string;
}

/** `comms_sessions`: the sessions and conversations a node can be reached for. */
export interface CommsSessionsParams {
	/** Live sessions, or the conversations `/resume` lists. */
	view?: "live" | "conversations";
	all?: boolean;
	dir?: string;
	limit?: number;
	after?: string;
	/** Ask that peer instead of this node. */
	node?: string;
}

/** `comms_reach`: open one conversation there, inspect one, or end one
 *  hosted session. */
export interface CommsReachParams {
	action?: "open" | "inspect" | "stop";
	name?: string;
	file?: string;
	sessionId?: string;
	dir?: string;
	node?: string;
}

/** `comms_input`: type into a hosted session. */
export interface CommsInputParams {
	name: string;
	text: string;
	node?: string;
}

/** `comms_session_wait`: hold on a session until it settles, streaming what
 *  it does. */
export interface CommsSessionWaitParams {
	name: string;
	/** The cursor comms_input or an earlier wait returned; its absence starts
	 *  the wait now. */
	cursor?: unknown;
	timeoutMs?: number;
	node?: string;
}
