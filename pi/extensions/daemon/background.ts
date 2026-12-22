/**
 * Remote-control backgrounding for Pi.
 *
 * Inside a hosted session (the pi-daemon sets PI_HOSTED and
 * PI_HOSTED_SESSION in every hosted child's env), /bg is an instantaneous
 * detach: it asks the daemon to drop the client bridge (pi-rc detach).
 * The pi process keeps running headless in the daemon until the user exits
 * it or deletes the session through pi's own session manager; reattach
 * with `pi-rc attach`. Extension commands execute immediately, even while
 * the agent is mid-turn, so the detach happens the moment /bg is entered.
 * The daemon drains the detached PTY so that output never stalls the
 * child. No continuation prompt is sent: a backgrounded session simply
 * idles once its in-flight work settles, and the user resumes it by
 * reattaching or starting a fresh `pi`.
 *
 * Outside hosting (non-wrapped starts: pi launched with arguments or
 * anything that bypassed the auto-hosting wrapper), /bg hands the session
 * over to the service: `pi-rc handover --check` asks the daemon for a
 * verdict ("target:<name>" = will host under that name; "hosted:<name>"
 * = already hosted, attach instead), then `pi-rc handover --after-exit`
 * makes the daemon background its own wait-for-exit-then-host thread and
 * reply immediately — no detached helper needed. /bg NEVER aborts a
 * running operation: if the agent is mid-turn, pi prints a notice, waits
 * for the agent to fully settle (automatic retries, auto-compaction
 * retries and queued follow-ups included) and only then shuts down
 * gracefully, flushing the session; the daemon's wait thread has no
 * timeout, so it hosts the session as `pi --session <file>` whenever the
 * process goes away. Reattach later with `pi-rc attach`. Ephemeral
 * sessions (--no-session) cannot be handed over.
 *
 * The extension also announces the session file to the daemon on every
 * session start (and again if it changes): the daemon stores it per
 * hosted session so that an abnormally dying pi (crash, SIGKILL, OOM)
 * can be revived headless from the same conversation. The announce
 * reply also names any OTHER live hosted session backing the same
 * conversation — possible when pi's resume picker opens a live session
 * from a second terminal. With takeover (always requested) the daemon
 * resolves the duplicate: a BUSY holder wins — the daemon hands this
 * duplicate's bridge viewers to it and this pi shuts down, so resuming
 * a working conversation lands on the live view; holders that are
 * merely idle at the prompt instead get absorbed — this pi keeps the
 * conversation and stays open, so an in-TUI /resume never tears down
 * the view the user is in. Without a handoff or absorption (older
 * daemon, vanished holder) the extension falls back to a warning
 * naming the holder and its attach command, since pi has no
 * cross-process session locking.
 *
 * /new and /resume are carried, never terminated: pi's in-process
 * switch tears the current session down (session.abort() on an
 * in-flight turn). In a hosted session the extension cancels the
 * switch via session_before_switch and asks the daemon to carry
 * instead: /new moves this terminal's bridge onto a fresh hosted
 * session; /resume moves it onto a live holder of the picked
 * conversation or a fresh session resuming the file. Either way this
 * pi keeps running headless with its conversation — detach and attach
 * to the new view, old session backgrounded, in-flight work untouched.
 *
 * Run-state publishing keeps other terminals in sync: before each agent
 * turn the extension reports "busy" to the daemon and when the agent
 * loop settles it reports "idle", so `pi-rc ls` and every attach notice
 * can show whether the model is working without attaching. Both are
 * fire-and-forget; a missing or unreachable daemon only costs the
 * crash-revive safety net and the state display.
 *
 * /daemon-purge is the operator's manual force purge: it stops every
 * hosted session that is detached and model-idle immediately, whatever
 * its age. The automatic GC reaper only asks such sessions to reap
 * themselves through the `daemon_gc_reap` tool, after the reaper window
 * (`piDaemon.sessionReapIdleHours`); this command is the explicit forceful
 * counterpart, and it spares attached and busy sessions. Separately,
 * an automatic session-store sweep discards aged conversations no live
 * session backs.
 *
 * Ctrl+D cannot be used for this: pi refuses extension shortcuts that
 * conflict with a built-in binding (app.exit is Ctrl+D) — registration is
 * skipped with a startup diagnostic. /bg is the supported backgrounding
 * action; stock Ctrl+D behavior is untouched everywhere.
 */

import { existsSync } from "node:fs";
import type { ExecOptions } from "@earendil-works/pi-coding-agent";

import { EndpointResolver } from "../services/discovery.ts";
import { RunStatePublisher, type IdleOrigin } from "../session-state/publisher.ts";
import type { ActivityOptions } from "../session-state/activity.ts";
import { HandoverHold } from "./handover.ts";
import { RuntimeLayout, resolvePiRc } from "./paths.ts";
import { ProcessRunner } from "./process-runner.ts";
import { DaemonSupervisor } from "./supervisor.ts";

/** One line of the daemon's announce reply, parsed. */
interface Handoff {
	name: string;
	state: string;
}

export class RcBackground {
	/** Session file already reported to the daemon; skipped announces
	 *  keep the per-prompt hook free of execs. */
	private announced: string | null = null;

	private readonly piRc: string;
	private readonly hold: HandoverHold;
	private readonly supervisor: DaemonSupervisor;
	private readonly platform: string;

	/** Owns the OS launcher for pi-rc, built from the injected exec. */
	private readonly runner: ProcessRunner;

	constructor(
		exec: (file: string, args: string[], options?: ExecOptions) => Promise<any>,
		hold: HandoverHold = new HandoverHold(),
		supervisor: DaemonSupervisor | null = null,
		platform: string = process.platform,
	) {
		// One launcher for the whole app: the injected platform picks the
		// OS launch shape (the Python interpreter prefix on Windows, a
		// direct exec elsewhere), so the app's own pi-rc calls and the
		// supervisor's systemd probes follow the same injected reality.
		this.runner = new ProcessRunner(exec, platform);
		this.hold = hold;
		// Default supervisor shares this app's exec and platform so its
		// systemd probes and detached spawn follow the injected reality.
		this.supervisor = supervisor
			?? new DaemonSupervisor(new RuntimeLayout().daemon(), platform,
				this.runner);
		this.platform = platform;
		this.piRc = resolvePiRc();
	}

	/** Run pi-rc through the shared OS launcher. */
	private runPiRc(args: string[]): Promise<any> {
		return this.runner.run(this.piRc, args);
	}

	/** PI_HOSTED_SESSION is the full daemon name ("pi-<base>"); pi-rc's
	 *  session_name() prepends another "pi-", so commands taking a name
	 *  get the short form exactly like detach does. */
	private hostedSession(): string {
		return (process.env.PI_HOSTED_SESSION || "").replace(/^pi-/, "");
	}

	/** Answer one GC reap offer for this hosted session. True only when the
	 *  daemon consumed this exact offer and echoed it; a refusal, a missing
	 *  echo or a failed round-trip hands the claim back and leaves the
	 *  session running, so the caller must not shut down on false. */
	async acknowledgeGcReap(requestId: string, empty = false): Promise<boolean> {
		const session = this.hostedSession();
		if (!session || !requestId) return false;
		try {
			const result = await this.runPiRc(
				["gc-reap-ack", session, requestId,
				 ...(empty ? ["--empty"] : [])]);
			if (result.code === 0) return true;
		} catch {
			// An answer that never reached the daemon is no answer at all:
			// the claim is handed back below instead of fencing the run.
		}
		try {
			await this.runPiRc(
				["gc-reap-ack", session, requestId, "--release"]);
		} catch {
			// The run stays fenced only until its child exits.
		}
		return false;
	}

	/** Ensure the daemon is reachable, starting the background service
	 *  when it is not present: the user unit where a service manager
	 *  owns the daemon (the fresh daemon's roster converge shuts any
	 *  stray detached successor down), the detached windowless daemon
	 *  where none does. Best-effort; returns whether it started
	 *  something so the caller can tell the user. */
	async ensureDaemon(): Promise<boolean> {
		return this.supervisor.ensure();
	}

	/** The operator's manual force purge: stop every hosted session that
	 *  is detached and model-idle, whatever its age, and keep its
	 *  conversation. This is the explicit counterpart to the automatic
	 *  voluntary reap request, and returns the stopped session names from
	 *  pi-rc's tab-delimited report. Attached and busy sessions are never
	 *  purged. */
	async purgeIdleSessions(): Promise<string[]> {
		const result = await this.runPiRc(["daemon-purge"]);
		if (result.code !== 0) {
			throw new Error((result.stderr || result.stdout || "").trim()
				|| `pi-rc daemon-purge exit ${result.code}`);
		}
		return (result.stdout || "")
			.split("\n")
			.filter((line: string) => line.startsWith("purged\t"))
			.map((line: string) => line.slice("purged\t".length).trim())
			.filter(Boolean);
	}

	/** Whether a service manager owns the daemon (see
	 *  DaemonSupervisor.hasServiceUnit — the probe's single owner). */
	async hasServiceUnit(): Promise<boolean> {
		return this.supervisor.hasServiceUnit();
	}

	/** Whether this host can restart the daemon for the caller: Windows
	 *  restarts it through the supervisor, and a POSIX host only where
	 *  the unit exists. */
	async managesDaemon(): Promise<boolean> {
		return this.platform === "win32" || await this.hasServiceUnit();
	}

	/** Restart the background service directly. Wherever a service
	 *  manager owns the daemon (POSIX with the unit installed) the
	 *  fresh daemon is born supervised, so the unit is what restarts
	 *  it; Windows has no service manager, so the daemon is stopped
	 *  and the supervisor respawns it windowless. The persisted
	 *  registry survives, so a later attach resumes a hosted session's
	 *  conversation; nothing respawns by itself. Throws on failure so
	 *  the caller can report and keep the session alive. */
	async restartService(): Promise<void> {
		if (this.platform === "win32") {
			const stop = await this.runPiRc(["daemon-stop"]);
			if (stop.code !== 0 && !stop.killed) {
				throw new Error((stop.stderr || "").trim()
					|| `pi-rc daemon-stop exit ${stop.code}`);
			}
			await this.supervisor.ensure();
			// The windowless spawn publishes the endpoint asynchronously;
			// give it a bounded window to come up.
			const deadline = Date.now() + 5000;
			while (!existsSync(new EndpointResolver().resolve())
				&& Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 100));
			}
			if (!existsSync(new EndpointResolver().resolve())) {
				throw new Error("daemon did not come back up");
			}
			return;
		}
		const result = await this.runner.run("systemctl",
			["--user", "restart", "pi-daemon.service"]);
		if (result.code !== 0) {
			throw new Error((result.stderr || result.stdout || "").trim()
				|| `systemctl exit ${result.code}`);
		}
	}

	/** Tell the daemon which session file backs this hosted pi so an
	 *  abnormal death can be revived as `pi --session <file>`. The daemon
	 *  also rewrites its registry argv with it, so a later attach resumes
	 *  the same conversation instead of a blank one, and replies
	 *  with any other live holder of the same conversation plus, with
	 *  takeover, its resolution of the duplicate. No-op outside hosting
	 *  and for ephemeral sessions; failures are retried on the next
	 *  prompt (the announced marker is only set on success). */
	async announce(ctx: any): Promise<void> {
		const session = this.hostedSession();
		if (!session) return;
		const file: string | null | undefined =
			ctx?.sessionManager?.getSessionFile?.();
		if (!file || file === this.announced) return;
		try {
			const result = await this.runPiRc(
				["announce", session, file, "--takeover"]);
			if (result.code !== 0) return;
			this.announced = file;
			const lines: string[] = (result.stdout || "")
				.split("\n")
				.map((l: string) => l.trim());
			const handoff: Handoff | undefined = lines
				.map((l) => /^handoff (.+)\t(\S+)$/.exec(l))
				.filter(Boolean)
				.map((m) => ({ name: m![1], state: m![2] }))[0];
			const tookOver: string[] = lines
				.filter((l) => l.startsWith("took-over\t"))
				.map((l) => l.slice("took-over\t".length))
				.filter(Boolean);
			if (tookOver.length > 0) {
				// Idle holders of the picked conversation were absorbed:
				// this session keeps the conversation and stays open — no
				// shutdown, the user never leaves their view.
				ctx?.ui?.notify?.(
					`Took this conversation over from idle session${tookOver.length > 1 ? "s" : ""} ` +
						`${tookOver.join(", ")}; their views follow here.`,
					"info",
				);
				return;
			}
			if (handoff) {
				if (typeof ctx?.shutdown === "function") {
					ctx?.ui?.notify?.(
						`This conversation is already live in ${handoff.name} ` +
							`(${handoff.state === "busy" ? "model working" : "idle"}); ` +
							`handing this view over to it.`,
						"info",
					);
					ctx.shutdown();
				} else {
					// Without a way to shut this duplicate down it would
					// linger headless beside the holder; point the user at
					// the live view instead.
					ctx?.ui?.notify?.(
						`This conversation is already live in ${handoff.name} ` +
							`(${handoff.state === "busy" ? "model working" : "idle"}); ` +
							`attach there: pi-rc attach ${handoff.name}`,
						"warning",
					);
				}
				return;
			}
			// Multi-terminal sync without a handoff (daemon too old to take
			// over, or the holder vanished): another live hosted session
			// backing this conversation means pi's picker duplicated a live
			// session; the copies would diverge silently (pi has no
			// cross-process session locking).
			const others: string[] = lines
				.filter((l) => l.startsWith("also-live "))
				.map((l) => l.split(/\s+/)[1])
				.filter(Boolean);
			if (others.length > 0) {
				ctx?.ui?.notify?.(
					`This conversation is also live in hosted session${others.length > 1 ? "s" : ""} ${others.join(", ")}; ` +
						`those copies do not share state with this one. Attach the live one instead: pi-rc attach ${others[0]}`,
					"warning",
				);
			}
		} catch {
			// The daemon stores nothing: crash revival is simply unavailable.
		}
	}

	/** The runtime is going away: no further publish describes this
	 *  session (see the publisher module). Only a quit ends the process;
	 *  a reload or a session switch keeps it, and its publishes must land. */
	stopPublishing(reason?: string): void {
		RunStatePublisher.shared.stop(reason);
	}

	/** A model turn begins: the number it takes is what a reap offer binds to. */
	beginModelTurn(): number {
		return RunStatePublisher.shared.beginTurn();
	}

	/** Configure what a hosted session may report about the tool it runs. */
	configureActivity(options: ActivityOptions): void {
		RunStatePublisher.shared.configureActivity(options);
	}

	/** A run ended or a runtime was replaced: nothing is running. */
	resetActivity(): void {
		RunStatePublisher.shared.resetActivity();
	}

	/** One tool call begins: it becomes what this session is doing. */
	beginActivity(callId: string, tool: string, input: unknown,
		ctx?: any): void {
		const session = this.hostedSession();
		if (!session) return;
		if (ctx && !ctx?.sessionManager?.getSessionFile?.()) return;
		RunStatePublisher.shared.beginActivity(callId, tool, input);
	}

	/** One tool call finalized, whether it ran, was blocked or aborted. */
	endActivity(callId: string): void {
		RunStatePublisher.shared.endActivity(callId);
	}

	/** One tool call begins or ends a blocking hold, which is what
	 *  separates `waiting` from `busy` in the published state. */
	async setWaiting(waiting: boolean, callId?: string): Promise<void> {
		const session = this.hostedSession();
		if (!session) return;
		RunStatePublisher.shared.setWaiting(waiting, callId);
		await this.setState(waiting ? "waiting" : "busy");
	}

	/** Publish whether the model is working so other terminals can see
	 *  the state in `pi-rc ls` and attach notices without attaching.
	 *  Skipped without a session file: hosted `--no-session` children
	 *  (one-shots) inherit this session's name in their env,
	 *  and their start/end would otherwise overwrite the working
	 *  session's daemon-side state. Fire-and-forget: cosmetic only when
	 *  the daemon is unreachable.
	 *
	 *  The daemon keeps these publishes as a durable run-outcome record,
	 *  so two rules matter here: nothing is published after a quit, which
	 *  pi always emits before it disposes the runtime — a turn killed
	 *  mid-flight must stay `busy` and read as a death, not as a settle,
	 *  while a reload in the same process goes on publishing — and
	 *  `aborted` rides along with the idle publish so an interrupted turn
	 *  is never mistaken for a finished one. `seq` orders this publisher
	 *  against the offload one. */
	async setState(state: "busy" | "idle" | "waiting", aborted = false,
		ctx?: any, origin?: IdleOrigin): Promise<void> {
		const session = this.hostedSession();
		if (!session) return;
		if (ctx && !ctx?.sessionManager?.getSessionFile?.()) return;
		await RunStatePublisher.shared.publish((args) => this.runPiRc(args),
												session, state, aborted, origin);
	}

	/** The daemon closes every attached client bridge for this session;
	 *  the session and its pi process stay alive hosted (milliseconds
	 *  round-trip). With several terminals sharing the view, /bg drops
	 *  all of them — the daemon cannot tell which one asked. The user
	 *  reattaches with: pi-rc attach <name>. */
	async detach(ctx: any): Promise<void> {
		const session = this.hostedSession();
		if (!session) return;
		const result = await this.runPiRc( ["detach", session]);
		if (result.code !== 0 && !result.killed) {
			ctx?.ui?.notify?.(
				`Detach failed: ${(result.stderr || result.stdout || "").trim() || `exit ${result.code}`}`,
				"warning",
			);
			return;
		}
	}

	/** Take the running pi out of the foreground WITHOUT ever touching the
	 *  model: /bg must never stop or abort an in-flight operation. If the
	 *  agent is busy, ctx.waitForIdle() resolves only when the whole agent
	 *  loop has settled (automatic retries, auto-compaction retries and
	 *  queued follow-ups included — the settle signal pi's agent_settled
	 *  event also reports); pi then exits cleanly through ctx.shutdown(),
	 *  which flushes the session before the process goes away. The
	 *  daemon's wait-for-exit thread (pi-daemon handover_thread) polls the
	 *  pid with no timeout, so a long settle simply delays the adoption.
	 *  If the settle wait itself fails, pi stays up untouched: the daemon
	 *  keeps waiting and adoption still happens whenever this pi later
	 *  exits for any reason. */
	async exitAfterSettle(ctx: any): Promise<void> {
		if (!ctx?.isIdle?.()) {
			ctx?.ui?.notify?.(
				"bg: waiting for the current operation to settle before backgrounding...",
				"info",
			);
			if (typeof ctx.waitForIdle === "function") {
				await ctx.waitForIdle();
			}
			// Without waitForIdle (older pi), ctx.shutdown() below still
			// defers until the agent is idle, so the wait degrades to the
			// same graceful behavior rather than an interruption.
		}
		// Graceful: flushes the session before the process goes away; the
		// daemon starts the hosted session only after this process is gone.
		ctx.shutdown();
	}

	/** Take the running pi out of the foreground WITHOUT ever touching
	 *  the model, handing its saved session to the pi-daemon. */
	async handover(ctx: any): Promise<void> {
		const sessionFile: string | null | undefined =
			ctx?.sessionManager?.getSessionFile?.();
		if (!sessionFile) {
			ctx?.ui?.notify?.(
				"Cannot background an ephemeral session (--no-session): nothing is persisted to hand over.",
				"warning",
			);
			return;
		}

		const dir = process.cwd();

		// Preflight: the daemon hosts one session per target name, so ask it
		// for the verdict for this exact session file: "target:<name>" means
		// host under that name (a distinct name when the directory's primary
		// is taken by another conversation); "hosted:<name>" (with exit 3)
		// means this session is already hosted — attach instead of
		// duplicating it. Exit 4 means the daemon is unreachable.
		const check = await this.runPiRc(
			["handover", sessionFile, dir, "--check"]);
		const verdict = (check.stdout || "").trim();
		const match = /^(target|hosted):(.+)$/.exec(verdict);
		if (match && match[1] === "hosted") {
			ctx?.ui?.notify?.(
				`This session is already hosted (${match[2]}); attach with: pi-rc attach ${match[2].replace(/^pi-/, "")}`,
				"warning",
			);
			return;
		}
		if (check.code !== 0 || !match) {
			ctx?.ui?.notify?.(
				`Handover unavailable: ${(check.stderr || check.stdout || "").trim() || `exit ${check.code}`}`,
				"warning",
			);
			return;
		}
		const name = match[2];

		// Register the handover with the daemon and keep the connection
		// open: its EOF when this pi exits is the daemon's host signal
		// (connection liveness, never a pid probe). Fall back to a
		// short-lived pi-rc that holds the same connection itself when the
		// endpoint file is not reachable.
		const held = await this.hold.open(sessionFile, dir);
		if (!held) {
			void this.runPiRc( [
				"handover",
				sessionFile,
				dir,
				"--after-exit",
				String(process.pid),
			]);
		}

		ctx?.ui?.notify?.(
			`Handing this session to the pi-daemon as ${name}; pi will exit and the session lives on there. Reattach later with: pi-rc attach ${name.replace(/^pi-/, "")}`,
			"info",
		);
		// Fire-and-forget so the TUI stays responsive during the settle
		// wait; the handler returns immediately either way.
		void this.exitAfterSettle(ctx).catch((err: unknown) => {
			ctx?.ui?.notify?.(
				`bg: could not finish backgrounding (${err instanceof Error ? err.message : String(err)}); pi stays up and the daemon adopts the session whenever pi exits.`,
				"warning",
			);
		});
	}

	/** /bg: detach when hosted, hand over to the pi-daemon
	 *  otherwise. */
	async background(ctx: any): Promise<void> {
		if (process.env.PI_HOSTED) {
			await this.detach(ctx);
		} else {
			await this.handover(ctx);
		}
	}

	/** /new and /resume must never terminate or abort a hosted session:
	 *  pi's in-process switch tears the current session down
	 *  (session.abort()). In a hosted session, cancel the switch and
	 *  carry instead — /new onto a fresh hosted session, /resume onto a
	 *  live holder of the picked conversation or a fresh session
	 *  resuming the file. If the daemon cannot do it, keep the session
	 *  and say why: a hosted /resume is never allowed to abort. Outside
	 *  hosting, pi's native behavior applies untouched. */
	async beforeSwitch(event: any, ctx: any): Promise<{ cancel: boolean } | void> {
		const reason = event?.reason;
		if (reason !== "new" && reason !== "resume") return;
		const session = this.hostedSession();
		if (!session) return;
		try {
			let failure: string | undefined;
			if (reason === "resume") {
				const target = event.targetSessionFile;
				const current = ctx?.sessionManager?.getSessionFile?.();
				if (target && target !== current) {
					const result = await this.runPiRc(
						["resume", session, target]);
					if (result.code !== 0) {
						failure = (result.stderr || "").trim()
							|| `pi-rc resume exit ${result.code}`;
					}
				}
			} else {
				const result = await this.runPiRc(["carry", session]);
				if (result.code !== 0) {
					failure = (result.stderr || "").trim()
						|| `pi-rc carry exit ${result.code}`;
				}
			}
			if (failure) {
				ctx?.ui?.notify?.(
					`Could not carry this hosted session (${failure}); ` +
					"staying here instead of aborting it.", "warning");
			}
		} catch (err) {
			ctx?.ui?.notify?.(
				`Daemon unreachable for ${reason} ` +
				`(${err instanceof Error ? err.message : String(err)}); ` +
				"staying here instead of aborting this session.", "warning");
		}
		return { cancel: true };
	}
}
