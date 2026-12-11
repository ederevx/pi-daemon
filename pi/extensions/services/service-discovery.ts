/**
 * Live `session-host` descriptors under the services root.
 *
 * The root and staleness rules mirror pi/lib/pi_services.py:
 * `$PI_SERVICES_DIR`, else `$XDG_RUNTIME_DIR/pi-services` on POSIX, else
 * `<tempdir>/pi-services` (Windows never uses XDG). A descriptor is
 * usable only while its protocol matches, its pid is alive, and its
 * endpoint file publishes dialable coordinates.
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ControlEndpoint } from "../control/endpoint.ts";

const SERVICE = "session-host";
const PROTOCOL = "pi-pty-host/1";

interface Descriptor {
	version?: unknown;
	protocol?: unknown;
	pid?: unknown;
	endpoint_file?: unknown;
}

interface Candidate {
	version: number;
	endpoint: string;
}

/** Owns root lookup, descriptor selection and liveness. */
export class ServiceDiscovery {
	private readonly env: NodeJS.ProcessEnv;
	private readonly platform: string;

	constructor(
		env: NodeJS.ProcessEnv = process.env,
		platform: string = process.platform,
	) {
		this.env = env;
		this.platform = platform;
	}

	/** The services root; an injected "win32" never reads XDG. */
	root(): string {
		if (this.env.PI_SERVICES_DIR) return this.env.PI_SERVICES_DIR;
		if (!this.platform.startsWith("win") && this.env.XDG_RUNTIME_DIR) {
			return join(this.env.XDG_RUNTIME_DIR, "pi-services");
		}
		return join(tmpdir(), "pi-services");
	}

	/** The highest-version live descriptor's endpoint, or undefined. Stale
	 *  descriptors are left in place: only the provider sweeps them. */
	endpoint(): string | undefined {
		const directory = join(this.root(), SERVICE);
		let names: string[];
		try {
			names = readdirSync(directory).sort();
		} catch {
			return undefined;
		}
		const found: Candidate[] = [];
		for (const name of names) {
			if (!name.endsWith(".json")) continue;
			const candidate = this.candidate(join(directory, name));
			if (candidate) found.push(candidate);
		}
		found.sort((a, b) => b.version - a.version);
		return found[0]?.endpoint;
	}

	/** One descriptor file's usable endpoint, or undefined. */
	private candidate(path: string): Candidate | undefined {
		let data: Descriptor;
		try {
			data = JSON.parse(readFileSync(path, "utf8")) as Descriptor;
		} catch {
			return undefined;
		}
		if (!data || typeof data !== "object") return undefined;
		if (data.protocol !== PROTOCOL) return undefined;
		if (typeof data.version !== "number"
			|| !Number.isInteger(data.version)) {
			return undefined;
		}
		if (!this.pidAlive(data.pid) || !this.dialable(data.endpoint_file)) {
			return undefined;
		}
		return { version: data.version, endpoint: data.endpoint_file as string };
	}

	/** Whether a descriptor's pid names a live process. Any probe error,
	 *  including EPERM, counts as gone, matching ProcessControl.pid_alive.
	 *  On POSIX a zombie is gone too. */
	private pidAlive(pid: unknown): boolean {
		if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
			return false;
		}
		try {
			process.kill(pid, 0);
			if (process.platform === "win32") return true;
			try {
				const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
				return !stat.slice(stat.lastIndexOf(")") + 1).trimStart()
					.startsWith("Z");
			} catch {
				return true;
			}
		} catch {
			return false;
		}
	}

	/** Whether an endpoint file publishes dialable coordinates, without
	 *  dialing. */
	private dialable(path: unknown): boolean {
		if (typeof path !== "string" || !path) return false;
		try {
			return statSync(path).isFile()
				&& new ControlEndpoint(path).published() !== null;
		} catch {
			return false;
		}
	}
}
