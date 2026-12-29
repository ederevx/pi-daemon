/**
 * Command offloading for Pi — shell commands become daemon-owned tickets.
 *
 * The extension overrides the built-in `bash` tool with a variant whose
 * execution backend submits the command to pi-daemon as a ticket and
 * returns a successful claim at once: the daemon always owns execution,
 * no task holds the agent, and the call never returns the stock tool's
 * null-exit hand-off error. Nothing is delivered back automatically: the
 * result stays persisted in the daemon and the agent fetches it with
 * `daemon_tasks result` when it wants the output. A result is returned in
 * ONE GO when fetched (nothing is streamed into the tool result while it
 * runs), so agents read a complete result exactly once. Two departures
 * from the stock backend, both deliberate:
 *
 * - The daemon owns the process from the first instant; a bash `timeout`
 *   supplied to the tool is forwarded to the daemon, which enforces it
 *   daemon-side, so a timed-out ticket is reported failed when its
 *   deferred result arrives.
 * - If the daemon is unreachable, execution falls back to pi's local
 *   shell backend transparently — the agent only ever sees normal bash
 *   behavior. PI_OFFLOAD=off (or `piDaemon.offload.enabled=false`)
 *   disables offloading entirely, and the shell then runs locally with no
 *   onboarding prerequisite.
 *
 * With offloading enabled the extension's bash tool is gated exactly like
 * the daemon tools: until `pre_daemon` has been called in the session, the
 * call is blocked instead of being submitted to the daemon or run locally.
 * That gate belongs to the pre-daemon extension, which asks this module's
 * OffloadPolicy whether offloading is on.
 *
 * Tickets survive everything else: they outlive the submitting session
 * (daemon-owned execution) and are persisted in the daemon's tickets.json,
 * so a session that crashes or restarts can still fetch them later. The
 * `daemon_tasks` tool exposes the same machinery explicitly: submission,
 * status, one-go result fetch, an active result wait that returns as
 * soon as the ticket finishes (interruptible, steerable, live elapsed
 * status), live watch (incremental output via partial updates),
 * cancel, and per-session listing.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { OffloadExtension } from "./offload/extension.ts";
import { SessionKey } from "./offload/session-key.ts";
import type { Ticket } from "./offload/ticket-record.ts";
import { TicketResult } from "./offload/ticket-result.ts";

export { TicketClient } from "./offload/ticket-client.ts";
export type { DaemonTasks } from "./offload/daemon-tasks.ts";
export type { Ticket, TicketCost, TicketUsage } from "./offload/ticket-record.ts";

/** The entry adapter the tests import. */
export function formatResult(ticket: Ticket, output: string): string {
	return TicketResult.format(ticket, output);
}

export function sessionKeyOf(sessionFile?: string | null): string {
	return SessionKey.of(sessionFile);
}

export default function (pi: ExtensionAPI) {
	new OffloadExtension(pi).register();
}
