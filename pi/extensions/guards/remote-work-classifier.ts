/**
 * Remote-work classifier: decides what one shell command does to another
 * host.
 *
 * It knows only the command shapes the remote-work guards act on - the ssh
 * family, file-transfer clients, and a headless pi - and never runs
 * anything.
 *
 * Verdicts:
 *   transfer    - moving bytes to or from another host
 *   ssh-info    - version/config/key queries; no session
 *   ssh-tunnel  - a port forward with no remote command
 *   ssh-shell   - an interactive remote shell
 *   ssh-exec    - a remote command that is not transfer-only
 *   headless-pi - a pi agent run that is not a management subcommand
 *
 * A heredoc body is data, not command positions, unless a shell on that
 * line reads its standard input as a program; an unquoted body still runs
 * the substitutions it carries.
 *
 * This is a guard, not a sandbox: a command built at runtime (a script
 * written first, an interpreter, eval of a variable) is not seen.
 */

import {
	CommandPositionParser,
	type ShellCommand,
} from "./shell/command-position.ts";
import { ShellInvocation } from "./shell/invocation.ts";
import { ShellScanner } from "./shell/scanner.ts";
import { SshOptions } from "./ssh-options.ts";

export type RemoteVerdict =
	| "transfer"
	| "ssh-info"
	| "ssh-tunnel"
	| "ssh-shell"
	| "ssh-exec"
	| "headless-pi";

/** Text still to read: a script to split, or one command of a script. */
type Work = { kind: "script" | "command"; text: string; depth: number };

/** Owns the verdicts for a command string; stateless. */
export class RemoteWorkClassifier {
	/** Substitutions and `-c` scripts nested past this are not read. */
	static readonly MAX_DEPTH = 4;
	static readonly SSH_NAMES: ReadonlySet<string> = new Set([
		"ssh", "autossh", "mosh", "dbclient",
	]);
	/** The first word of a remote command that only moves bytes. */
	static readonly TRANSFER_WORDS: ReadonlySet<string> = new Set([
		"cat", "cd", "tar", "mkdir", "test", "true",
		"sha256sum", "sha1sum", "md5sum", "stat", "cmp",
		"gzip", "gunzip", "zcat", "xz", "zstd", "base64",
	]);
	static readonly PI_MANAGEMENT: ReadonlySet<string> = new Set([
		"install", "remove", "uninstall", "update", "list", "config",
	]);
	static readonly TAR_DANGEROUS: ReadonlySet<string> = new Set([
		"--to-command", "--checkpoint-action", "-I",
		"--use-compress-program", "-F", "--info-script",
		"--rsh-command",
	]);

	constructor(
		private readonly scanner: ShellScanner = new ShellScanner(),
		private readonly commands: CommandPositionParser =
			new CommandPositionParser(),
		private readonly shells: ShellInvocation = new ShellInvocation(),
		private readonly ssh: SshOptions = new SshOptions(),
	) {}

	/** Every verdict for the command, one per command position. */
	classify(command: string): RemoteVerdict[] {
		const verdicts: RemoteVerdict[] = [];
		const stack: Work[] = [{ kind: "script", text: command, depth: 0 }];
		for (let work = stack.pop(); work !== undefined; work = stack.pop()) {
			if (work.kind === "script") {
				this.unfold(work, stack);
				continue;
			}
			const position = this.commands.resolve(work.text);
			if (position === undefined) continue;
			if (ShellInvocation.SHELL_NAMES.has(position.name)) {
				const script = this.shells.script(position);
				if (script !== undefined) {
					stack.push({
						kind: "script",
						text: script,
						depth: work.depth,
					});
				}
				continue;
			}
			const verdict = this.verdict(position);
			if (verdict !== undefined) verdicts.push(verdict);
		}
		return verdicts;
	}

	/** Stack a script's parts so substitutions pop first, then commands. */
	private unfold(work: Work, stack: Work[]): void {
		if (work.depth > RemoteWorkClassifier.MAX_DEPTH) return;
		const { segments, nested } = this.scanner.scan(work.text);
		const depth = work.depth + 1;
		for (let at = segments.length - 1; at >= 0; at--) {
			stack.push({ kind: "command", text: segments[at], depth });
		}
		for (let at = nested.length - 1; at >= 0; at--) {
			stack.push({ kind: "script", text: nested[at], depth });
		}
	}

	/** What one command does to another host, if anything. */
	private verdict({ name, args }: ShellCommand): RemoteVerdict | undefined {
		if (RemoteWorkClassifier.SSH_NAMES.has(name)) {
			return this.sshVerdict(args);
		}
		if (name === "scp" || name === "sftp") {
			return this.transferVerdict(args);
		}
		if (name === "rsync") return this.rsyncVerdict(args);
		if (name === "pi") return this.piVerdict(args);
		return undefined;
	}

	// -- ssh family --------------------------------------------------------

	private sshVerdict(args: string[]): RemoteVerdict {
		const before = this.ssh.operands(args);
		const host = before.positional[0];
		// ssh re-parses options after the host; the first non-option after
		// it starts the remote command.
		const after = this.ssh.operands(before.positional.slice(1));
		if (before.info || after.info) return "ssh-info";
		if (before.remoteCommand || after.remoteCommand) return "ssh-exec";
		if (host === undefined) return "ssh-shell";
		if (before.tunnel || after.tunnel) return "ssh-tunnel";
		const remote = after.positional.join(" ").trim();
		if (remote === "") return "ssh-shell";
		return this.remoteIsTransfer(remote) ? "transfer" : "ssh-exec";
	}

	/** True when every segment of a remote command only moves bytes. */
	private remoteIsTransfer(remote: string): boolean {
		const scan = this.scanner.scan(remote);
		if (scan.nested.length > 0 || scan.segments.length === 0) {
			return false;
		}
		let sawCommand = false;
		for (const segment of scan.segments) {
			const command = this.commands.resolve(segment);
			if (command === undefined) continue;
			sawCommand = true;
			if (!RemoteWorkClassifier.TRANSFER_WORDS.has(command.name)) {
				return false;
			}
			if (command.name === "tar"
				&& this.tarRunsCommands(command.args)) {
				return false;
			}
		}
		return sawCommand;
	}

	/** tar options that execute a program instead of writing bytes. */
	private tarRunsCommands(args: string[]): boolean {
		return args.some((arg) => {
			const name = arg.split("=")[0];
			return RemoteWorkClassifier.TAR_DANGEROUS.has(name);
		});
	}

	// -- transfer clients --------------------------------------------------

	private transferVerdict(args: string[]): RemoteVerdict {
		for (let index = 0; index < args.length; index++) {
			const arg = args[index];
			const program = arg === "-S" ? (args[index + 1] ?? "")
				: arg.startsWith("-S") ? arg.slice(2) : "";
			if (program !== ""
				&& !RemoteWorkClassifier.SSH_NAMES
					.has(this.commands.basename(program))) {
				return "ssh-exec";
			}
		}
		return "transfer";
	}

	private rsyncVerdict(args: string[]): RemoteVerdict {
		let shell = "";
		let remotePath = "";
		for (let index = 0; index < args.length; index++) {
			const arg = args[index];
			if (arg === "-e" || arg === "--rsh") {
				shell = args[index + 1] ?? "";
			} else if (arg.startsWith("--rsh=")) {
				shell = arg.slice("--rsh=".length);
			} else if (arg.startsWith("-e") && arg.length > 2) {
				shell = arg.slice(2);
			} else if (arg === "--rsync-path") {
				remotePath = args[index + 1] ?? "";
			} else if (arg.startsWith("--rsync-path=")) {
				remotePath = arg.slice("--rsync-path=".length);
			}
		}
		if (remotePath !== ""
			&& !/^[A-Za-z0-9_./\\-]*rsync(\.exe)?$/.test(remotePath)) {
			return "ssh-exec";
		}
		if (shell === "") return "transfer";
		const client = this.commands.resolve(shell);
		if (client === undefined
			|| !RemoteWorkClassifier.SSH_NAMES.has(client.name)) {
			return "ssh-exec";
		}
		return this.ssh.operands(client.args).positional.length >= 2
			? "ssh-exec" : "transfer";
	}

	// -- headless pi -------------------------------------------------------

	/** A pi management subcommand is not an agent run; anything else is. */
	private piVerdict(args: string[]): RemoteVerdict | undefined {
		// An explicit headless form is an agent run whatever follows it.
		if (args.some((arg) => arg === "-p" || arg === "--print"
			|| arg === "--mode" || arg.startsWith("--mode="))) {
			return "headless-pi";
		}
		const plain = args.filter((arg) => !arg.startsWith("-"));
		if (plain.length === 0) {
			const metaOnly = args.length > 0 && args.every((arg) =>
				["-v", "--version", "-h", "--help"].includes(arg));
			return metaOnly ? undefined : "headless-pi";
		}
		return RemoteWorkClassifier.PI_MANAGEMENT.has(plain[0])
			? undefined : "headless-pi";
	}
}
