import { readFileSync } from "node:fs";

/** The daemon's loopback coordinates as written by `RuntimeLayout`. */
export interface EndpointCoordinates {
	host: string;
	port: number;
	token?: string;
}

/** Reads one endpoint file under either acceptance rule. */
export class ControlEndpoint {
	private readonly path: string;

	constructor(path: string) {
		this.path = path;
	}

	/** Coordinates with a string host and numeric port, else null. */
	typed(): EndpointCoordinates | null {
		const data = this.read();
		return typeof data?.host === "string" && typeof data?.port === "number"
			? data as EndpointCoordinates : null;
	}

	/** Coordinates with any non-empty host and port, else null: the
	 *  dialable rule of ServiceDirectory._endpoint_reachable. */
	published(): EndpointCoordinates | null {
		const data = this.read();
		return data?.host && data?.port ? data as EndpointCoordinates : null;
	}

	/** The parsed document, or null when unreadable. */
	private read(): Partial<EndpointCoordinates> | null {
		try {
			return JSON.parse(readFileSync(this.path, "utf8")) as
				Partial<EndpointCoordinates> | null;
		} catch {
			return null;
		}
	}
}
