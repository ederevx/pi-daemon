import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { RcBackground } from "./background.ts";
import { BackgroundCommand } from "./background-command.ts";
import { CommsSurface } from "./comms-surface.ts";
import { GcReapCommand } from "./gc-reap-command.ts";
import { PurgeCommand } from "./purge-command.ts";
import { ReloadCommand } from "./reload-command.ts";
import { SessionHooks } from "./session-hooks.ts";
import { SessionTitle } from "./session-title.ts";
import { SettingsCommand } from "./settings-command.ts";

/** Compose the pi-daemon extension. The call order is the event order:
 *  the session watchers arm before any command can run. */
export default function (pi: ExtensionAPI) {
	const app = new RcBackground((file, args) => pi.exec(file, args));
	const reload = new ReloadCommand(pi, app);
	const title = new SessionTitle(pi);
	const gcReap = new GcReapCommand(pi, app, title);
	const comms = new CommsSurface(pi, app);

	reload.watch();
	gcReap.start();
	gcReap.register();
	comms.install();
	reload.register();

	new BackgroundCommand(pi, app).register();
	new SettingsCommand(pi).register();
	new PurgeCommand(pi, app).register();
	new SessionHooks(pi, app).install();
	title.register();
	// Last: the session hooks' listener positions are part of their contract.
	gcReap.bindTurns();
}
