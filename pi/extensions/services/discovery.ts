/**
 * Control-endpoint resolution for the daemon extensions: an explicit
 * path, PI_DAEMON_ENDPOINT, the live `session-host` descriptor, then the
 * legacy runtime path. Resolution happens at use, never at module load.
 */

import { LegacyEndpoint } from "./legacy-endpoint.ts";
import { ServiceDiscovery } from "./service-discovery.ts";

/** Owns the precedence between the endpoint sources. */
export class EndpointResolver {
	private readonly env: NodeJS.ProcessEnv;
	private readonly platform: string;

	constructor(
		env: NodeJS.ProcessEnv = process.env,
		platform: string = process.platform,
	) {
		this.env = env;
		this.platform = platform;
	}

	/** The control endpoint path. */
	resolve(explicit?: string): string {
		return explicit
			|| this.env.PI_DAEMON_ENDPOINT
			|| (new ServiceDiscovery(this.env, this.platform).endpoint()
				?? new LegacyEndpoint(this.env, this.platform).path());
	}
}

/** The function entry daemon.ts imports. */
export function resolveEndpointPath(
	explicit?: string,
	platform: string = process.platform,
): string {
	return new EndpointResolver(process.env, platform).resolve(explicit);
}
