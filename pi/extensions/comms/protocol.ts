/**
 * pi-daemon — the agent-comms tool contract.
 *
 * The request shapes and envelope vocabulary the tools and the service
 * share. The argv each tool produces, the CLI's exit vocabulary, and the
 * acknowledgement marker have their own owners and are re-exported here
 * for the callers that name this contract.
 */

import { CommsAckProtocol } from "./ack-protocol.ts";
import type { PublishedActivity } from "../session-state/activity.ts";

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

/** The receiver's own hold on this session's mailbox: the one consumer of
 *  the receive path, bounded by the service's own timeout. */
export interface CommsReceiveParams {
	after?: number;
	timeoutMs: number;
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
	/** The mailbox identity the launched agent binds. */
	agentId: string;
	/** The daemon session's name, shown in comms_sessions; pi's /resume
	 *  title still follows its first user message. */
	name: string;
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

/** `comms_session_wait`: follow one hosted session's run until it settles,
 *  ends, or the bound passes. */
export interface CommsSessionCursor {
	version: 2;
	/** The node that hosts the session the cursor names. */
	nodeId: string;
	name: string;
	/** The record generation: a name that changes hands is another session. */
	generation: string;
	/** The run the cursor has read. */
	run: number;
	/** The publication the cursor has read. */
	seq: number;
	/** The run the wait follows. */
	targetRun: number;
}

export interface CommsSessionWaitParams {
	name: string;
	/** The node hosting the session. */
	node?: string;
	/** The peer's mailbox identity, when it differs from its session name. */
	agentId?: string;
	/** The cursor `comms_input` or an earlier wait returned; its absence
	 *  starts the wait now. */
	cursor?: CommsSessionCursor;
	/** How long the whole call may run, in whole seconds; zero takes one
	 *  observation. */
	timeoutSeconds?: number;
}

/** How one wait ended: the caller's own early stop is `detached`. */
export type SessionWaitStatus =
	| "settled"
	| "aborted"
	| "ended"
	| "cursor-expired"
	| "timed-out"
	| "detached";

/** What one wait returns to the model. */
export interface SessionWaitResult {
	status: SessionWaitStatus;
	name: string;
	nodeId?: string;
	state?: "busy" | "idle" | "waiting";
	cursor?: CommsSessionCursor;
	/** Why the run ended, or why the wait stopped short. */
	reason?: string;
	verdict?: string;
	/** Whether the run the wait names had started when it last looked. */
	started: boolean;
	/** How long this call waited, in whole seconds. */
	waitedSeconds: number;
}

/** The tool one observed run is running, bounded and already sanitized.
 *  Only a session that publishes activity reports one. */
export interface SessionActivity extends PublishedActivity {
	/** The run the hosting daemon attributed this activity to. */
	run: number;
}

/** One state observation, held by the service until the run it names
 *  changes. */
export interface SessionObservation {
	status: "ok" | "ended" | "timed-out" | "cursor-expired";
	name: string;
	nodeId?: string;
	state?: "busy" | "idle" | "waiting";
	origin?: "startup" | "reload" | "settled";
	started?: boolean;
	reason?: string;
	verdict?: string;
	signal?: number;
	exit?: number;
	/** `settled` or `aborted` once the run's completion is recorded. */
	outcome?: "settled" | "aborted";
	/** What the observed run is running, when its publisher reports it. */
	activity?: SessionActivity;
	cursor?: CommsSessionCursor;
	maxWaitMs?: number;
}
