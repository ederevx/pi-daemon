/**
 * The one publisher of a hosted session's model run state.
 *
 * The daemon keeps each publish as a durable run-outcome record, so the
 * record is only trustworthy when every publisher in the process shares
 * three rules. They live here, not in the extensions, because two writers
 * exist (the backgrounding extension's before_agent_start/agent_settled
 * hooks and the offload extension's ticket waits) and a rule kept twice
 * drifts:
 *
 * - one monotonic seq for the whole process, so the daemon can drop a
 *   publish that arrived out of order and a late `busy` cannot overwrite
 *   the `idle` that came after it;
 * - every publish names this process, so the daemon can refuse a state
 *   from a child it has already replaced: the client it launches survives
 *   a killed pi, and without the name its request would land on the record
 *   the session's successor has just opened, with a seq that outranks it;
 * - publishing stops at a quit, which pi always emits before it disposes
 *   the runtime. A turn killed mid-flight therefore keeps its `busy`
 *   record and is reported as a death, never as a settle - while a reload
 *   or a session switch, which replaces the runtime inside the same
 *   process, goes on publishing;
 * - `aborted` rides with an idle publish, so an interrupted turn is
 *   reported as run-aborted instead of settled.
 *
 * The counter and the stop flag are process-wide, not merely module-wide:
 * pi loads each extension with `moduleCache: false`, so daemon.ts and
 * offload.ts get a separate instance of this module and a plain
 * module-level singleton would hand each of them its own counter - after
 * a few turns one publisher's stamps would sit permanently under the
 * other's and its publishes would be dropped for good. The shared state
 * therefore hangs off `globalThis` under a registered symbol, which is
 * the one thing a duplicated module instance cannot duplicate.
 *
 * Executing `pi-rc state` is injected, so this module owns the protocol
 * and nothing about how a host launches the client.
 */

import {
	RunActivity,
	type ActivityOptions,
	type PublishedActivity,
} from "./activity.ts";

export type StateExec = (args: string[]) => Promise<unknown>;

export type RunState = "busy" | "idle" | "waiting";

/** Why a session reports idle: a fresh runtime, a reload inside the process,
 *  or a run that really settled. Only the last one completes a run. */
export type IdleOrigin = "startup" | "reload" | "settled";

/** What a run-state writer depends on. */
export interface RunStateSink {
	publish(
		exec: StateExec,
		session: string,
		state: RunState,
		aborted?: boolean,
		origin?: IdleOrigin,
	): Promise<void>;
	stop(reason?: string): void;
	resume(): void;
}

/** The record module copies share. Its key and fields outlive an upgrade:
 *  a reload loads new code into a process that already holds one. */
interface RunLifecycle {
	seq: number;
	stopped: boolean;
	/** The model turns this process has begun. */
	turn: number;
	/** The invocation numbers the activity record counts. */
	nextActivityId?: number;
	/** What this runtime is running, when a surface configured it. */
	activity?: RunActivity;
	/** The last launch, so a sampled activity may reuse it. */
	exec?: StateExec;
	session?: string;
	state?: RunState;
	/** The newest accepted ordinary publication: a sample's fence. */
	base?: number;
	/** Whether the serving daemon answers activity in a publication. */
	supported?: boolean;
	/** The newest ordinary publication a receipt may still name. */
	ordinarySeq?: number;
}

export class RunStatePublisher implements RunStateSink {
	private static readonly KEY =
		Symbol.for("pi-daemon.session-state.publisher");

	/** The instance the extensions publish through. */
	static readonly shared = new RunStatePublisher(
		RunStatePublisher.processLifecycle());

	/** Without the process's record, a publisher is isolated. */
	constructor(
		private readonly state: RunLifecycle = { seq: 0, stopped: false,
			turn: 0 },
	) {}

	/** The one record in this process, whichever module copy asks. A
	 *  record an older release left may lack a field this one adds. */
	private static processLifecycle(): RunLifecycle {
		const holder = globalThis as unknown as Record<symbol, RunLifecycle>;
		const state = holder[RunStatePublisher.KEY]
			??= { seq: 0, stopped: false, turn: 0 };
		state.turn ??= 0;
		return state;
	}

	/** A model turn begins: its number is what an offer binds to. */
	beginTurn(): number {
		this.state.turn += 1;
		// A turn begins with no command: what the last one ran is history.
		this.state.activity?.reset();
		return this.state.turn;
	}

	/** Configure what this runtime may publish, once per surface install. */
	configureActivity(options: ActivityOptions): void {
		this.state.activity?.close();
		this.state.activity = new RunActivity(
			options,
			() => this.state.nextActivityId =
				(this.state.nextActivityId ?? 0) + 1,
			(activity) => this.launchActivity(activity),
		);
	}

	/** One tool call begins in this session. */
	beginActivity(callId: string, tool: string, input: unknown): void {
		this.state.activity?.begin(callId, tool, input);
	}

	/** One tool call finalized, however it ended. */
	endActivity(callId: string): void {
		this.state.activity?.end(callId);
	}

	/** One tool call blocks on another agent or a ticket, or stops. */
	setWaiting(waiting: boolean, callId?: string): void {
		this.state.activity?.waiting(callId, waiting);
	}

	/** Whether a call is blocked, which is what `waiting` reports. */
	blocked(): boolean {
		return this.state.activity?.blocked() ?? false;
	}

	/** A run ended or a runtime was replaced: nothing is running. */
	resetActivity(): void {
		this.state.activity?.reset();
	}

	/** session_shutdown: only a quit ends the process. A reload, a new
	 *  session, a resume or a fork replaces the session runtime inside the
	 *  same process, and that runtime's publishes must land - a stop that
	 *  outlived its session would silence every later turn for good, and an
	 *  idle publish after a death would report it as a settle. */
	stop(reason?: string): void {
		// A runtime that is going away runs nothing else: a reload or a
		// session replacement disposes the tracker too, so an old timer can
		// never publish through the runtime that replaces it.
		this.state.activity?.close();
		this.state.activity = undefined;
		this.state.exec = undefined;
		this.state.session = undefined;
		this.state.state = undefined;
		this.state.base = undefined;
		this.state.supported = false;
		this.state.ordinarySeq = undefined;
		if (reason === undefined || reason === "quit") {
			this.state.stopped = true;
		}
	}

	/** session_start: a runtime that starts after a quit in the same
	 *  process may publish again - a stop guards the session that ended, not
	 *  the process it happened to live in. */
	resume(): void {
		this.state.stopped = false;
	}

	/** Publish one state change for `session`. Errors never surface: the
	 *  state is display and evidence, never a control signal. */
	publish(
		exec: StateExec,
		session: string,
		state: RunState,
		aborted = false,
		origin?: IdleOrigin,
	): Promise<void> {
		if (this.state.stopped) return Promise.resolve();
		// The state a session is in is its own rule: while any call is
		// blocked, a `busy` request still means the session is waiting.
		if (state === "busy" && this.blocked()) state = "waiting";
		const seq = this.state.seq++;
		this.state.exec = exec;
		this.state.session = session;
		this.state.state = state;
		// A fence is only good until the next ordinary publication is out:
		// a sample must never be accepted against a state that moved.
		this.state.ordinarySeq = seq;
		this.state.base = undefined;
		const args = [
			"state", session, state, "--seq", String(seq),
			"--turn", String(this.state.turn),
			"--pid", String(process.pid),
		];
		if (aborted) args.push("--aborted");
		if (state === "idle" && origin) args.push("--origin", origin);
		if (state === "idle") this.state.activity?.reset();
		// A host that throws before it launches the client must not abort the
		// publish's caller, either: the caller is a turn that is about to work.
		try {
			return Promise.resolve(exec(args)).then(
				(result) => this.receipt(result, seq),
				() => undefined,
			);
		} catch {
			return Promise.resolve();
		}
	}

	/** Read what the daemon said about one publication: a daemon that names
	 *  its activity version accepts samples, and an accepted ordinary
	 *  publication becomes the fence a sample is checked against. Only the
	 *  newest launch may answer - a late receipt names a state that moved. */
	private receipt(result: unknown, seq: number): void {
		if (seq !== this.state.ordinarySeq) return;
		const answer = RunStatePublisher.answer(result);
		this.state.supported = answer?.activityVersion === 1;
		this.state.base = this.state.supported && answer?.accepted === true
			? seq : undefined;
		// A command sampled while no fence was available is retried now,
		// and only a fence that exists can accept one.
		if (this.state.base !== undefined) this.state.activity?.retry();
	}

	/** Publish one sampled activity on its own, fenced by the ordinary
	 *  publication it belongs to so a late sample cannot reopen a run.
	 *  True only when the daemon accepted this exact sample. */
	private async launchActivity(
		activity: PublishedActivity | undefined,
	): Promise<boolean> {
		const state = this.state;
		const current = state.state;
		if (state.stopped || !state.supported || state.exec === undefined ||
			state.session === undefined || state.base === undefined ||
			(current !== "busy" && current !== "waiting")) return false;
		const args = [
			"state", state.session, current, "--seq", String(state.seq++),
			"--turn", String(state.turn),
			"--pid", String(process.pid),
			"--activity", activity ? JSON.stringify(activity) : "null",
			"--activity-base", String(state.base),
		];
		try {
			const answer = RunStatePublisher.answer(await state.exec(args));
			return answer?.activityVersion === 1 && answer.accepted === true;
		} catch {
			// A sample is display only: a failed launch changes nothing.
			return false;
		}
	}

	/** One publication's machine-readable answer, when the client gave one. */
	private static answer(result: unknown): {
		activityVersion?: number;
		accepted?: boolean;
	} | undefined {
		const stdout = (result as { stdout?: unknown } | null)?.stdout;
		if (typeof stdout !== "string") return undefined;
		try {
			const parsed = JSON.parse(stdout.trim());
			return parsed !== null && typeof parsed === "object" ? parsed : undefined;
		} catch {
			return undefined;
		}
	}
}
