/**
 * pi-daemon control transport shared by the extension tools.
 *
 * One authenticated JSONL request per connection: read the loopback
 * endpoint file, send the mandatory `hello`+token handshake, send the
 * command, read the single reply, close. Failures are returned as
 * `{ok:false, error}` values, never thrown, so a missing or busy daemon
 * degrades to a tool message instead of breaking the turn.
 */

import { EndpointResolver } from "../services/discovery.ts";
import { ControlEndpoint } from "./endpoint.ts";
import { ControlExchange, type ControlResponse } from "./exchange.ts";

export type { ControlResponse };

/** The requester the tool depends on; `ControlClient` is the real one
 *  and tests inject a stub. */
export interface ControlRequester {
	request(cmd: Record<string, unknown>): Promise<ControlResponse>;
}

/** One-shot authenticated client of the daemon control socket. */
export class ControlClient implements ControlRequester {
	private readonly path: string;
	private readonly timeoutMs: number;

	constructor(path: string = new EndpointResolver().resolve(), timeoutMs = 4000) {
		this.path = path;
		this.timeoutMs = timeoutMs;
	}

	/** Send one command and return its reply, or a failure value. */
	async request(cmd: Record<string, unknown>): Promise<ControlResponse> {
		const endpoint = new ControlEndpoint(this.path).typed();
		if (endpoint === null) return { ok: false, error: "no-daemon" };
		try {
			return await new ControlExchange(endpoint).run(cmd,
				{ timeoutMs: this.timeoutMs });
		} catch (error) {
			return {
				ok: false,
				error: "daemon-unavailable",
				message: error instanceof Error ? error.message : String(error),
			};
		}
	}
}
