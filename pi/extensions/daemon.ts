/**
 * pi-daemon extension entry point.
 *
 * The extension is composed in ./daemon/composition.ts; this file keeps the
 * public surface that callers and tests import.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import composition from "./daemon/composition.ts";

export default function (pi: ExtensionAPI) {
	return composition(pi);
}

export { RcBackground } from "./daemon/background.ts";
export { GcReapWatcher } from "./daemon/gc-reap.ts";
export { settledAborted } from "./daemon/gc-reap.ts";
export { HandoverHold } from "./daemon/handover.ts";
export { windowlessCandidates } from "./daemon/interpreter.ts";
export { resolvePiRc, stateHome, reloadSignalDir } from "./daemon/paths.ts";
export { ProcessRunner } from "./daemon/process-runner.ts";
export { HostedReloadWatcher } from "./daemon/reload-watcher.ts";
export { DaemonSupervisor } from "./daemon/supervisor.ts";
