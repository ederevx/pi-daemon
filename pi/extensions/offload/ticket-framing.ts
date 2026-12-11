/** pi-daemon — the pi-rc argv builders and stdout parsers. */

import type { Ticket } from "./ticket-record.ts";
import { DaemonUnavailable } from "./daemon-unavailable.ts";

export class TicketFraming {
	static submitArgs(
		session: string,
		cwd: string,
		command: string,
		env: Record<string, string>,
		timeout?: number,
	): string[] {
		const args = ["ticket-submit", "--session", session, "--cwd", cwd];
		for (const [key, value] of Object.entries(env)) {
			args.push("--env", `${key}=${value}`);
		}
		if (typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0) {
			args.push("--timeout", String(timeout));
		}
		args.push("--", command);
		return args;
	}

	static submittedId(out: string): string {
		const match = /^ticket (\S+)$/m.exec(out.trim());
		if (!match) {
			throw new DaemonUnavailable(
				`unexpected ticket-submit reply: ${out.trim()}`);
		}
		return match[1];
	}

	static waitArgs(id: string, seconds: number): string[] {
		return ["ticket-wait", id, ...(seconds > 0 ? [String(seconds)] : [])];
	}

	static record(out: string): Ticket {
		const line = out.trim().split("\n")[0] || "";
		const ticket = JSON.parse(line) as Ticket;
		if (!ticket || typeof ticket.id !== "string") {
			throw new DaemonUnavailable("malformed ticket record");
		}
		return ticket;
	}

	static listArgs(session?: string): string[] {
		return ["ticket-list", ...(session ? [session] : [])];
	}

	static records(out: string): Ticket[] {
		return out
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Ticket);
	}

	static chunk(out: string, offset: number): { data: Buffer; next: number } {
		const data = Buffer.from(out.trim(), "base64");
		return { data, next: offset + data.length };
	}
}
