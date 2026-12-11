import { ControlEndpoint } from "../control/endpoint.ts";
import { ControlExchange } from "../control/exchange.ts";
import { EndpointResolver } from "../services/discovery.ts";

/** Holds a control connection open until this pi exits: the daemon hosts
 *  the handed-over session when the connection reaches EOF, so liveness
 *  is connection-based and never a pid probe. */
export class HandoverHold {
	private readonly path: string | undefined;
	/** The exchange whose open connection is the hold. */
	private held: ControlExchange | null = null;

	constructor(path?: string) {
		this.path = path;
	}

	/** Send the hold handover and resolve true once the daemon has
	 *  registered it. The connection stays open; its later close (this
	 *  process exiting) is the daemon's host signal. */
	async open(file: string, dir: string): Promise<boolean> {
		try {
			const endpoint = new ControlEndpoint(
				this.path ?? new EndpointResolver().resolve()).published();
			if (endpoint === null) return false;
			const exchange = new ControlExchange(endpoint);
			const reply = await exchange.run(
				{ cmd: "handover", file, dir, hold: true },
				{ retainOnSuccess: true });
			if (!reply.ok) return false;
			this.held = exchange;
			return true;
		} catch {
			return false;
		}
	}
}
