/**
 * pi-daemon — transport for the agent-comms tools.
 *
 * `pi/bin/pi-comms` is the only client of the service, so the extension
 * runs it instead of speaking `pi-rpc/1` a second time. One invocation
 * is one outcome: the parsed JSON answer, or the CLI's stderr and exit
 * code. Failures are values here, never throws, so a missing service
 * degrades to a tool error instead of breaking the turn.
 */

import { existsSync } from "node:fs";
import type { ExecOptions } from "@earendil-works/pi-coding-agent";

import type { ProcessRunner } from "../daemon.ts";
import { CommsAnswer } from "./answer.ts";
import { CommsBinary } from "./binary.ts";
import { CommsIdentity } from "./identity.ts";

/** One CLI invocation, successful or not. */
export interface CommsOutcome {
	command: string;
	argv: string[];
	exitCode: number | null;
	stdout: string;
	stderr: string;
	/** The service's answer; an array when `replay --all` printed pages. */
	answer: unknown;
	killed: boolean;
	/** Set when nothing was run: the binary is missing or unresolvable. */
	missingBinary?: string;
}

/** Runs `pi-comms --format json <command>` and reports what came back. */
export class CommsCli {
	private readonly identityResolver: CommsIdentity;
	private readonly binaryResolver: CommsBinary;

	/** The environment is read per call so a test can redirect the binary. */
	constructor(
		private readonly runner: Pick<ProcessRunner, "run">,
		env: NodeJS.ProcessEnv = process.env,
	) {
		this.identityResolver = new CommsIdentity(env);
		this.binaryResolver = new CommsBinary(env);
	}

	/** One command; `timeoutMs` bounds the whole child, not the hold. An
	 *  explicit `agent` runs the call as that mailbox instead of this
	 *  session's own identity: an acknowledgement settles mail kept for the
	 *  agent it was addressed to, and the service answers for the mailbox
	 *  the call names. */
	async run(
		command: string,
		argv: string[],
		options: ExecOptions = {},
		agent?: string,
	): Promise<CommsOutcome> {
		const argvWithAgent = this.withAgent(argv, agent || this.identity());
		const binary = this.binaryResolver.path();
		if (!existsSync(binary)) {
			return {
				command,
				argv: argvWithAgent,
				exitCode: null,
				stdout: "",
				stderr: "",
				answer: undefined,
				killed: false,
				missingBinary: binary,
			};
		}
		let result: { stdout?: string; stderr?: string; code?: number; killed?: boolean };
		try {
			result = await this.runner.run(
				binary,
				["--format", "json", ...argvWithAgent],
				options,
			);
		} catch (error) {
			return {
				command,
				argv: argvWithAgent,
				exitCode: null,
				stdout: "",
				stderr: error instanceof Error ? error.message : String(error),
				answer: undefined,
				killed: false,
			};
		}
		const stdout = result.stdout ?? "";
		const stderr = result.stderr ?? "";
		return {
			command,
			argv: argvWithAgent,
			exitCode: result.killed ? null : (result.code ?? 0),
			stdout,
			stderr,
			answer: CommsAnswer.parse(stdout),
			killed: Boolean(result.killed),
		};
	}

	/** The identity every command acts as. */
	identity(): string {
		return this.identityResolver.name();
	}

	/** One command's argv with the identity in front of it, if there is one. */
	private withAgent(argv: string[], identity: string): string[] {
		return identity ? ["--agent", identity, ...argv] : argv;
	}
}
