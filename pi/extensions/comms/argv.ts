/** pi-daemon — the argv each agent-comms tool produces. */

import type {
	CommsAckParams,
	CommsInputParams,
	CommsPeersParams,
	CommsReachParams,
	CommsReplayParams,
	CommsSendParams,
	CommsSessionWaitParams,
	CommsSessionsParams,
	CommsSpawnParams,
	CommsWaitParams,
} from "./protocol.ts";

/** The argv for each command, without the global `--format json` prefix. */
export class CommsArgv {
	/** `--at` is a global option, so it precedes the command name: the whole
	 *  command runs where that peer is and prints that peer's answer. */
	private static at(node?: string): string[] {
		return node ? [`--at=${node}`] : [];
	}

	/** A string payload travels through `--text` so it stays a string; any
	 *  other JSON value is the positional the CLI decodes as JSON. */
	static send(params: CommsSendParams & { requestId: string }): string[] {
		const argv = [...CommsArgv.at(params.at), "send", params.to];
		if (params.node) argv.push(`--node=${params.node}`);
		if (params.kind) argv.push(`--kind=${params.kind}`);
		argv.push(`--request-id=${params.requestId}`);
		if (typeof params.payload === "string") {
			argv.push(`--text=${params.payload}`);
		} else {
			argv.push(JSON.stringify(params.payload));
		}
		return argv;
	}

	static wait(params: CommsWaitParams): string[] {
		const argv = [...CommsArgv.at(params.node), "wait"];
		if (params.after !== undefined) argv.push(`--after=${params.after}`);
		if (params.limit !== undefined) argv.push(`--limit=${params.limit}`);
		if (params.timeoutMs !== undefined) {
			argv.push(`--timeout-ms=${params.timeoutMs}`);
		}
		return argv;
	}

	static replay(params: CommsReplayParams): string[] {
		const argv = [...CommsArgv.at(params.node), "replay"];
		if (params.after !== undefined) argv.push(`--after=${params.after}`);
		if (params.limit !== undefined) argv.push(`--limit=${params.limit}`);
		if (params.all) argv.push("--all");
		return argv;
	}

	static ack(params: CommsAckParams): string[] {
		return [...CommsArgv.at(params.node), "ack", ...params.messageIds];
	}

	static spawn(params: CommsSpawnParams): string[] {
		const argv = [...CommsArgv.at(params.node), "spawn"];
		argv.push(`--agent-id=${params.agentId}`);
		if (params.requestId) argv.push(`--request-id=${params.requestId}`);
		if (params.task !== undefined) argv.push(`--task=${params.task}`);
		argv.push(params.dir);
		if (params.task === undefined && params.argv) {
			argv.push("--", ...params.argv);
		}
		return argv;
	}

	static peers(node?: string): string[] {
		return [...CommsArgv.at(node), "peer", "list"];
	}

	static sessions(params: CommsSessionsParams): string[] {
		const argv = [...CommsArgv.at(params.node), "session"];
		if (params.view === "conversations") {
			argv.push("conversations");
			if (params.dir) argv.push(`--dir=${params.dir}`);
			if (params.limit !== undefined) argv.push(`--limit=${params.limit}`);
			if (params.after !== undefined) argv.push(`--after=${params.after}`);
			return argv;
		}
		argv.push("list");
		if (params.all) argv.push("--all");
		return argv;
	}

	static reach(params: CommsReachParams): string[] {
		const argv = [...CommsArgv.at(params.node), "session"];
		if (params.action === "stop") {
			return [...argv, "stop", params.name ?? ""];
		}
		if (params.action === "inspect") {
			return [...argv, "inspect", `--name=${params.name ?? ""}`];
		}
		argv.push("open");
		if (params.name) argv.push(`--name=${params.name}`);
		if (params.file) argv.push(`--file=${params.file}`);
		if (params.sessionId) argv.push(`--id=${params.sessionId}`);
		if (params.dir) argv.push(`--dir=${params.dir}`);
		return argv;
	}

	/** The text travels through `--text` so it stays exactly as given. */
	static input(params: CommsInputParams): string[] {
		return [...CommsArgv.at(params.node), "session", "input", params.name,
			`--text=${params.text}`];
	}

	static sessionWait(params: CommsSessionWaitParams): string[] {
		const argv = [...CommsArgv.at(params.node), "session", "wait",
			params.name];
		if (params.cursor !== undefined) {
			argv.push(`--cursor=${JSON.stringify(params.cursor)}`);
		}
		if (params.timeoutMs !== undefined) {
			argv.push(`--timeout-ms=${params.timeoutMs}`);
		}
		return argv;
	}
}
