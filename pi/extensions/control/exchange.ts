import { createConnection, type Socket } from "node:net";

import type { EndpointCoordinates } from "./endpoint.ts";

/** A control reply, or a locally synthesized failure. */
export type ControlResponse = Record<string, unknown>;

export interface ExchangeOptions {
	/** Leave the socket open when the reply is ok. */
	retainOnSuccess?: boolean;
	/** Idle limit; no limit when absent. */
	timeoutMs?: number;
}

interface Call {
	readonly socket: Socket;
	readonly cmd: Record<string, unknown>;
	readonly retain: boolean;
	readonly resolve: (reply: ControlResponse) => void;
	readonly reject: (error: Error) => void;
}

/** One authenticated JSONL command and reply on one connection. */
export class ControlExchange {
	private readonly endpoint: EndpointCoordinates;
	private call: Call | null = null;
	private buffer = "";
	private greeted = false;
	private settled = false;

	constructor(endpoint: EndpointCoordinates) {
		this.endpoint = endpoint;
	}

	/** Greet, send `cmd`, and resolve its reply; a transport failure
	 *  rejects. An exchange runs once. */
	run(
		cmd: Record<string, unknown>,
		options: ExchangeOptions = {},
	): Promise<ControlResponse> {
		return new Promise<ControlResponse>((resolve, reject) => {
			if (this.call !== null) throw new Error("exchange-already-run");
			const socket = createConnection({
				host: this.endpoint.host,
				port: this.endpoint.port,
			});
			const call: Call = {
				socket,
				cmd,
				retain: options.retainOnSuccess === true,
				resolve,
				reject,
			};
			this.call = call;
			socket.setNoDelay(true);
			if (options.timeoutMs !== undefined) {
				socket.setTimeout(options.timeoutMs);
			}
			socket.on("connect", () => this.send(call,
				{ cmd: "hello", token: this.endpoint.token }));
			socket.on("data", (chunk: Buffer) => this.receive(call, chunk));
			socket.on("timeout", () =>
				this.fail(call, new Error("daemon-timeout")));
			socket.on("error", (error: Error) => this.fail(call, error));
			socket.on("close", () =>
				this.fail(call, new Error("daemon-closed")));
		});
	}

	private send(call: Call, frame: Record<string, unknown>): void {
		call.socket.write(JSON.stringify(frame) + "\n");
	}

	/** Buffer bytes and take every complete line. A retained socket keeps
	 *  draining here after the reply. */
	private receive(call: Call, chunk: Buffer): void {
		if (this.settled) return;
		this.buffer += String(chunk);
		while (!this.settled) {
			const index = this.buffer.indexOf("\n");
			if (index < 0) return;
			const line = this.buffer.slice(0, index);
			this.buffer = this.buffer.slice(index + 1);
			if (line.trim()) this.accept(call, line);
		}
	}

	/** Advance the greeting, then the reply, by one line. */
	private accept(call: Call, line: string): void {
		const frame = this.parse(line);
		if (frame === null) {
			this.fail(call, new Error("bad-control-line"));
		} else if (this.greeted) {
			this.finish(call, frame);
		} else if (frame.ok !== true) {
			this.finish(call, { ok: false, error: "handshake-rejected" });
		} else {
			this.greeted = true;
			this.send(call, call.cmd);
		}
	}

	/** A frame is an object or it is nothing: JSON `null`, an array or a
	 *  bare scalar would reach `frame.ok` outside every catch. */
	private parse(line: string): ControlResponse | null {
		try {
			const parsed: unknown = JSON.parse(line);
			return parsed !== null && typeof parsed === "object"
				&& !Array.isArray(parsed) ? parsed as ControlResponse : null;
		} catch {
			return null;
		}
	}

	private finish(call: Call, reply: ControlResponse): void {
		if (this.settled) return;
		this.settled = true;
		if (!call.retain || !reply.ok) call.socket.destroy();
		call.resolve(reply);
	}

	private fail(call: Call, error: Error): void {
		if (this.settled) return;
		this.settled = true;
		call.socket.destroy();
		call.reject(error);
	}
}
