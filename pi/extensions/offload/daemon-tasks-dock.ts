/** pi-daemon — the /daemon-tasks dock: settings-styled list of every
 *  daemon ticket across sessions. Running first, then Finished. Enter
 *  cancels a running ticket or removes a finished one; the owning
 *  session's own watcher delivers the cancellation notice when it is
 *  still alive. The list live-polls the daemon once a second while
 *  mounted. */

import { matchesKey, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";

import { TicketOutcome } from "../tickets/ticket-state.ts";
import type { TicketClient } from "./ticket-client.ts";
import type { Ticket } from "./ticket-record.ts";
import { DockExpansion } from "./dock-expansion.ts";
import { DockPoll } from "./dock-poll.ts";
import { DockRows } from "./dock-rows.ts";
import { DockView } from "./dock-view.ts";

export class DaemonTasksDock {
	private readonly rows: DockRows;
	private readonly expansion: DockExpansion;
	private readonly view: DockView;
	private readonly poll: DockPoll<Ticket[]>;
	private tui: TUI | null = null;
	private done: ((result: null) => void) | null = null;

	constructor(
		private readonly client: TicketClient,
		private readonly sessionKey: string,
	) {
		this.rows = new DockRows(sessionKey);
		this.poll = new DockPoll<Ticket[]>(
			() => this.client.list(),
			(tickets) => this.rows.load(tickets),
			(error) => this.rows.fail(
				error instanceof Error ? error.message : String(error)),
			() => this.repaint(),
		);
		this.expansion = new DockExpansion(client,
			() => this.repaint(), () => void this.poll.run());
		this.view = new DockView(this.rows, this.expansion);
	}

	/** Mounts the dock like /settings (non-overlay ui.custom) and blocks
	 *  until Esc; cancel/remove actions happen in-view and refresh. */
	async run(ui: any): Promise<void> {
		try {
			await ui.custom((tui: TUI, theme: any, _kb: any, done: (r: null) => void) => {
				void _kb;
				this.tui = tui;
				this.view.themed(theme);
				this.done = done;
				// ui.custom re-invokes the mount factory per render; without
				// this guard every mount started another 1s poll chain,
				// multiplying into a spawn storm of pi-rc children (with
				// unreaped zombies).
				if (!this.mounted) {
					this.mounted = true;
					void this.poll.run();
				}
				return this;
			});
		} catch (err) {
			const reason = err instanceof Error ? err.message : String(err);
			ui.notify?.(`pi-daemon: daemon tasks presentation failed: ${reason}`,
				"error");
		} finally {
			this.stop();
		}
	}

	private mounted = false;

	stop(): void {
		this.poll.stop();
	}

	render(width: number): string[] {
		return this.view.render(width);
	}

	invalidate(): void {}

	handleInput(data: string): void {
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.stop();
			this.done?.(null);
			return;
		}
		if (matchesKey(data, "tab")) {
			// Fold/unfold the global (other-sessions) section.
			this.rows.toggleOthers();
			this.repaint();
			return;
		}
		if (this.rows.visible.length === 0) return;
		if (matchesKey(data, "up")) {
			this.rows.move(-1);
		} else if (matchesKey(data, "down")) {
			this.rows.move(1);
		} else if (matchesKey(data, "enter") || data === " ") {
			this.expansion.toggle(this.rows.current.id);
		} else if (data === "c") {
			this.discard(this.rows.current);
			return;
		} else return;
		this.repaint();
	}

	handleMouse(event: TuiMouseEvent): { handled: boolean } {
		if (this.rows.visible.length === 0) return { handled: false };
		if (event.type === "wheel") {
			this.rows.move(event.wheelDelta && event.wheelDelta < 0 ? -1 : 1);
		} else if (event.type === "press" || event.type === "click") {
			const hit = this.view.hit(event.y);
			if (hit === null) return { handled: false };
			if (hit === "others") this.rows.toggleOthers();
			else this.rows.select(hit);
		} else return { handled: false };
		this.repaint();
		return { handled: true };
	}

	private discard(ticket: Ticket): void {
		const action = TicketOutcome.isRunning(ticket.status)
			? this.client.cancel(ticket.id)
			: this.client.remove(ticket.id);
		void action.catch(() => undefined).then(() => this.poll.run());
	}

	private repaint(): void {
		this.tui?.requestRender();
	}
}
