import { rmSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { RcBackground } from "./background.ts";
import { settledAborted } from "./gc-reap.ts";
import { RuntimeLayout } from "./paths.ts";

/** Installs the session and agent hooks that drive the record and the
 *  daemon lifecycle. Their registration order is part of the contract. */
export class SessionHooks {
	constructor(
		private readonly pi: ExtensionAPI,
		private readonly app: RcBackground,
	) {}

	install(): void {
		// A brand-new session may not have written its file when
		// session_start fires; re-check on the first prompt (and after /fork
		// etc., which fire their own session_start). The announced-file guard
		// keeps repeats free. The first prompt is also where a turn begins:
		// report busy.
		this.pi.on("session_start", async (event, ctx) => {
			// Auto-start: wherever the background service is not present at
			// session start — a dead user unit on systemd hosts, a missing
			// endpoint elsewhere — the supervisor brings it up through the
			// mechanism the host provides, and the user is told once.
			if (await this.app.ensureDaemon()) {
				ctx?.ui?.notify?.(
					"The background pi-daemon was not running; it has been " +
						"started.",
					"info",
				);
			}
			await this.app.announce(ctx);
			// A runtime that replaces another starts with nothing running.
			this.app.resetActivity();
			// A fresh runtime and an in-process reload both open on idle; only
			// the origin tells them apart from a run that really settled.
			await this.app.setState("idle", false, ctx,
				event.reason === "reload" ? "reload" : "startup");
		});
		// After an in-place /reload (daemon-triggered extension updates) do
		// the reload silently: consume the daemon's diff stamp so a later
		// manual /reload never repeats a stale report, and never tell the
		// agent what changed. The stamp is written by the daemon
		// (extensions_reload) before it types /reload into this session; a
		// manual /reload has no stamp and skips straight out.
		this.pi.on("session_start", async (event) => {
			if (event.reason !== "reload") return;
			const diffPath = new RuntimeLayout().extensionsDiff();
			rmSync(diffPath, { force: true });
		});
		this.pi.on("before_agent_start", async (_event, ctx) => {
			await this.app.announce(ctx);
			this.app.resetActivity();
			await this.app.setState("busy", false, ctx);
		});
		// A run pi starts on its own - a `triggerTurn` message from this
		// extension or the offload one - never reaches before_agent_start; the
		// agent loop itself emits agent_start for every run, whoever started
		// it, so the record is busy from the first moment of any turn. The
		// ledger counts a run only on a real transition, so the user turns that
		// fire both hooks are one run, not two.
		this.pi.on("agent_start", async (_event, ctx) => {
			await this.app.setState("busy", false, ctx);
		});
		// Every model turn begins here, and its number is published.
		this.pi.on("turn_start", async (_event, ctx) => {
			this.app.beginModelTurn();
			await this.app.setState("busy", false, ctx);
		});
		// Every tool the run executes is what this session reports it is
		// doing. `tool_call` carries the input, so the record can name the
		// command; `tool_execution_end` fires for every finalized call,
		// including one a gate blocked and one that never ran.
		this.pi.on("tool_call", (event, ctx) => {
			this.app.beginActivity(event.toolCallId, event.toolName,
				event.input, ctx);
		});
		this.pi.on("tool_execution_end", (event) => {
			this.app.endActivity(event.toolCallId);
		});
		// A run reports idle only once it has really settled: retries,
		// compaction recovery and queued follow-ups continue the run after
		// agent_end without re-firing before_agent_start, so publishing there
		// would leave a finished-looking state on a session still working.
		// The event itself carries no payload, so the abort has to be read
		// off the run it just finished.
		this.pi.on("agent_settled", async (_event, ctx) => {
			this.app.resetActivity();
			await this.app.setState("idle", settledAborted(ctx), ctx, "settled");
		});
		this.pi.on("session_shutdown", async (event) => {
			this.app.stopPublishing(event?.reason);
		});
		this.pi.on("session_before_switch", async (event, ctx) => {
			return this.app.beforeSwitch(event, ctx);
		});
	}
}
