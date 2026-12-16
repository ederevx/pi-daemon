/**
 * pi-daemon — settings dock tests.
 *
 * SettingsStore must write the piDaemon namespace atomically while
 * preserving every other key and the file mode, and must never overwrite
 * an unreadable file. DaemonSettingsPresenter must own the full row set
 * (with env pinning), the non-TUI listing, and the TUI view; the
 * daemon-settings command must persist a change and report it.
 */

import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
	scratchDir,
	skip,
	test,
	assert,
	assertEq,
	assertMatches,
	withEnv,
} from "./harness.ts";
import { SettingsStore } from "../../pi/extensions/settings/store.ts";
import {
	DaemonSettingsPresenter,
} from "../../pi/extensions/settings/presenter.ts";
import { DaemonPolicy } from "../../pi/extensions/settings/daemon-policy.ts";
import {
	DelegationPolicy,
} from "../../pi/extensions/settings/delegation-policy.ts";
import { SettingResolver } from "../../pi/extensions/settings/kit/resolver.ts";
import { DAEMON_SETTINGS } from "../../pi/extensions/settings/declarations.ts";
import { SettingsEditor } from "../../pi/extensions/settings/kit/editor.ts";
import { OffloadPolicy } from "../../pi/extensions/settings/offload-policy.ts";
import { RemotePolicy } from "../../pi/extensions/settings/remote-policy.ts";
import {
	CommsPolicy,
	COMMS_FLOORS,
} from "../../pi/extensions/settings/comms-policy.ts";
import { deliveryFromSeconds } from "../../pi/extensions/comms/receiver.ts";
import { SettingCodec } from "../../pi/extensions/settings/kit/codec.ts";
import type { DaemonSettingsView } from "../../pi/extensions/settings/view.ts";
import { default as factory } from "../../pi/extensions/daemon.ts";
import { initTheme } from "@earendil-works/pi-coding-agent";

// The dock's editor rows build pi's own terminal components, which read the
// theme before this file can construct them.
initTheme("dark");

const ROW_IDS = [
	"sessionReapIdleHours",
	"mailboxIdleSeconds",
	"gcIdleHours",
	"reloadSignalGraceSeconds",
	"offload.enabled",
	"remoteGuard.enabled",
	"transcriptGcAutomatic",
	"transcriptGcExclusive",
	"transcriptGcUnbacked",
	"comms.enabled",
	"comms.previewChars",
	"comms.waitUpdateSeconds",
	"comms.waitLiveLines",
	"comms.waitHistoryLines",
	"comms.activityArguments",
	"comms.holdSeconds",
	"comms.retryInitialSeconds",
	"comms.retryMaxSeconds",
	"delegation.enabled",
	"delegation.bandPercent",
	"delegation.largePercent",
	"restoreDefaults",
];

const DEFAULT_LISTING = [
	"pi-daemon-settings:",
	"  Session reap idle (hours): Ask detached model-idle hosted sessions to exit after this many hours; 0 disables — current: 1",
	"  Empty mailbox retention (seconds): Retire a mailbox that holds no mail after this long without use, unless a session, launch or peer holds it — current: 86400",
	"  Store retention (hours): Age limit for stopped records and unheld conversations; 0 disables — current: 168",
	"  Reload signal grace (seconds): Wait for an in-session reload signal before typing /reload — current: 2",
	"  Offload enabled: Enable bash offloading — current: true",
	"  Remote work guard: Refuse remote shells and remote work; file transfers remain allowed — current: true",
	"  Automatic conversation cleanup: Run the transcript cleanup pass on the daemon's schedule — current: false",
	"  Allow unattended deletion: Permit cleanup to delete conversations with no owner present; it neither schedules cleanup nor makes a conversation eligible on its own — current: false",
	"  Clean up /resume conversations: Let cleanup also take aged conversations no stopped record backs, such as interactive pi or /fork ones; it does not schedule cleanup — current: false",
	"  Communications enabled: Off disables the receiver, delivery and the acknowledgement gate — current: true",
	"  Preview length (characters): The collapsed one-line preview's length; at least 12 characters — current: 96",
	"  Wait update interval (seconds): How often a foreground wait refreshes its tool window — current: 1",
	"  Wait tail lines: How many lines a session wait shows as it streams — current: 9",
	"  Wait history lines: How many lines one session wait keeps; never below the tail — current: 40",
	"  Show tool arguments in session waits: Include selected command and path previews in the activity a local or linked peer sees — current: true",
	"  Receive hold (seconds): How long a receive call holds before returning; 0 returns at once — current: 60",
	"  Initial retry delay (seconds): The receiver's first delay after a failing hold — current: 1",
	"  Maximum retry delay (seconds): The receiver's retry ceiling; never below the initial delay — current: 30",
	"  Delegation gate: Require a delegation assessment before implementation tools — current: true",
	"  Delegation band (%): Ask again after the work grows by this share of the model's window; 0 asks once — current: 10",
	"  Delegation size (%): New ordinary splits require this share of the model's context window. An independent audit can split at any size. 0 counts every measured task as large — current: 25",
	"  Restore default configuration: Delete the stored piDaemon overrides and return every option to its built-in default. Options pinned by an environment variable still win. — current: ",
].join("\n");

/** The daemon-owned and extension-owned env vars, cleared for hermetic
 *  default-value assertions. */
const ALL_ENV = {
	PI_DAEMON_SESSION_REAP_IDLE_HOURS: undefined,
	PI_DAEMON_GC_IDLE_HOURS: undefined,
	PI_DAEMON_TRANSCRIPT_GC_UNBACKED: undefined,
	PI_DAEMON_IDLE_TIMEOUT_HOURS: undefined,
	PI_PTYD_MIN_REVIVE_LIFE: undefined,
	PI_PTYD_RELOAD_GUARD_GRACE: undefined,
	PI_PTYD_RELOAD_SIGNAL_GRACE: undefined,
	PI_PTYD_TICKET_TTL_HOURS: undefined,
	PI_PTYD_TICKET_GC: undefined,
	PI_PTYD_EXT_WATCH: undefined,
	PI_PTYD_TRANSCRIPT_INDEX: undefined,
	PI_PTYD_TRANSCRIPT_INDEX_INTERVAL: undefined,
	PI_DELEGATION_GATE: undefined,
	PI_DELEGATION_BAND_PERCENT: undefined,
	PI_DELEGATION_LARGE_PERCENT: undefined,
	PI_COMMS_SPAWN_ID: undefined,
	PI_PTYD_TRANSCRIPT_INDEX_MAX_MB: undefined,
	PI_PTYD_TRANSCRIPT_INDEX_MAX_LINE_MB: undefined,
	PI_OFFLOAD: undefined,
};

function theme(): { fg: (color: string, text: string) => string } {
	return { fg: (_color, text) => text };
}

/** A directory's entries in a stable order, for a no-stray-files check. */
function sortedEntries(dir: string): string[] {
	return readdirSync(dir).sort();
}

/** Capture what Node writes to stderr, including console's final LF. */
async function captureStderr(run: () => Promise<void>): Promise<string> {
	const chunks: string[] = [];
	const write = process.stderr.write;
	process.stderr.write = ((chunk: unknown) => {
		chunks.push(String(chunk));
		return true;
	}) as typeof process.stderr.write;
	try {
		await run();
	} finally {
		process.stderr.write = write;
	}
	return chunks.join("");
}

/** Minimal pi surface for the command-registration and e2e tests. */
class FakePi {
	readonly commands = new Map<string, unknown>();
	on(): void {}
	registerCommand(name: string, def: unknown): void {
		this.commands.set(name, def);
	}
	registerTool(): void {}
	async exec(): Promise<{ code: number; stdout: string; stderr: string }> {
		return { code: 0, stdout: "", stderr: "" };
	}
	async sendUserMessage(): Promise<void> {}
	async sendMessage(): Promise<void> {}
}

test("settings: rows cover every piDaemon setting in order", async () => {
	const dir = join(scratchDir(), "rows-agent");
	await withEnv({ ...ALL_ENV, PI_CODING_AGENT_DIR: dir }, () => {
		const rows = new DaemonSettingsPresenter().rows();
		assertEq(rows.map((row) => row.id).join(","), ROW_IDS.join(","),
			"row ids and order");
		const offload = rows.find((row) => row.id === "offload.enabled")!;
		assertEq((offload.values ?? []).join(","), "true,false",
			"flag cycles true/false");
		assertEq(offload.value, "true", "offload default is on");
		const reap = rows.find((row) => row.id === "sessionReapIdleHours")!;
		assertEq(reap.value, "1", "session reap default is one hour");
		const store = rows.find((row) => row.id === "gcIdleHours")!;
		assert(store.submenu !== undefined, "number row opens an editor");
		assertEq(store.value, "168", "store retention default is one week");
		const restore = rows.find((row) => row.id === "restoreDefaults");
		assert(restore !== undefined, "restore action row appended");
		assertEq(restore.label, "Restore default configuration",
			"restore label");
		assertEq(restore.value, "", "restore row shows no value");
		assert(restore.submenu !== undefined,
			"restore row opens a confirmation");
	});
});

test("settings: every row and the full listing are pinned", async () => {
	const dir = join(scratchDir(), "all-rows-agent");
	const expectedRows = [
		["sessionReapIdleHours", "Session reap idle (hours)", "Ask detached model-idle hosted sessions to exit after this many hours; 0 disables", "1", null],
		["mailboxIdleSeconds", "Empty mailbox retention (seconds)", "Retire a mailbox that holds no mail after this long without use, unless a session, launch or peer holds it", "86400", null],
		["gcIdleHours", "Store retention (hours)", "Age limit for stopped records and unheld conversations; 0 disables", "168", null],
		["reloadSignalGraceSeconds", "Reload signal grace (seconds)", "Wait for an in-session reload signal before typing /reload", "2", null],
		["offload.enabled", "Offload enabled", "Enable bash offloading", "true", ["true", "false"]],
		["remoteGuard.enabled", "Remote work guard", "Refuse remote shells and remote work; file transfers remain allowed", "true", ["true", "false"]],
		["transcriptGcAutomatic", "Automatic conversation cleanup", "Run the transcript cleanup pass on the daemon's schedule", "false", ["true", "false"]],
		["transcriptGcExclusive", "Allow unattended deletion", "Permit cleanup to delete conversations with no owner present; it neither schedules cleanup nor makes a conversation eligible on its own", "false", ["true", "false"]],
		["transcriptGcUnbacked", "Clean up /resume conversations", "Let cleanup also take aged conversations no stopped record backs, such as interactive pi or /fork ones; it does not schedule cleanup", "false", ["true", "false"]],
		["comms.enabled", "Communications enabled", "Off disables the receiver, delivery and the acknowledgement gate", "true", ["true", "false"]],
		["comms.previewChars", "Preview length (characters)", "The collapsed one-line preview's length; at least 12 characters", "96", null],
		["comms.waitUpdateSeconds", "Wait update interval (seconds)", "How often a foreground wait refreshes its tool window", "1", null],
		["comms.waitLiveLines", "Wait tail lines", "How many lines a session wait shows as it streams", "9", null],
		["comms.waitHistoryLines", "Wait history lines", "How many lines one session wait keeps; never below the tail", "40", null],
		["comms.activityArguments", "Show tool arguments in session waits", "Include selected command and path previews in the activity a local or linked peer sees", "true", ["true", "false"]],
		["comms.holdSeconds", "Receive hold (seconds)", "How long a receive call holds before returning; 0 returns at once", "60", null],
		["comms.retryInitialSeconds", "Initial retry delay (seconds)", "The receiver's first delay after a failing hold", "1", null],
		["comms.retryMaxSeconds", "Maximum retry delay (seconds)", "The receiver's retry ceiling; never below the initial delay", "30", null],
		["delegation.enabled", "Delegation gate", "Require a delegation assessment before implementation tools", "true", ["true", "false"]],
		["delegation.bandPercent", "Delegation band (%)", "Ask again after the work grows by this share of the model's window; 0 asks once", "10", null],
		["delegation.largePercent", "Delegation size (%)", "New ordinary splits require this share of the model's context window. An independent audit can split at any size. 0 counts every measured task as large", "25", null],
		["restoreDefaults", "Restore default configuration", "Delete the stored piDaemon overrides and return every option to its built-in default. Options pinned by an environment variable still win.", "", null],
	];

	await withEnv({ ...ALL_ENV, PI_CODING_AGENT_DIR: dir }, async () => {
		const presenter = new DaemonSettingsPresenter();
		const rows = presenter.rows();
		assertEq(JSON.stringify(rows.map((row) =>
			[row.id, row.label, row.description, row.value,
				row.values ?? null])),
			JSON.stringify(expectedRows));
		const pi = new FakePi();
		factory(pi as never);
		const command = pi.commands.get("daemon-settings") as {
			handler: (args: unknown, ctx: unknown) => Promise<void>;
		};
		const stderr = await captureStderr(async () => {
			await command.handler([], { mode: "cli" });
		});
		assertEq(stderr, DEFAULT_LISTING + "\n");
	});
});

test("settings: the command pins and falls through in the full listing",
	async () => {
	const dir = join(scratchDir(), "overrides-listing-agent");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "settings.json"), JSON.stringify({
		piDaemon: {
			gcIdleHours: 72,
			delegation: { enabled: "off" },
		},
	}) + "\n");
	const pi = new FakePi();
	factory(pi as never);
	const command = pi.commands.get("daemon-settings") as {
		handler: (args: unknown, ctx: unknown) => Promise<void>;
	};
	const expected = DEFAULT_LISTING
		.replace("current: 168", "current: 72")
		.replace("Offload enabled: Enable bash offloading — current: true",
			"Offload enabled: Enable bash offloading. Read-only, set by " +
				"PI_OFFLOAD. — current: false")
		.replace("Delegation gate: Require a delegation assessment " +
			"before implementation tools — current: true",
			"Delegation gate: Require a delegation assessment " +
				"before implementation tools — current: false");
	await withEnv({
		...ALL_ENV,
		PI_CODING_AGENT_DIR: dir,
		PI_DAEMON_GC_IDLE_HOURS: "169",
		PI_OFFLOAD: "off",
	}, async () => {
		const stderr = await captureStderr(async () => {
			await command.handler([], { mode: "cli" });
		});
		assertEq(stderr, expected + "\n");
		assert(!expected.includes("Store retention (hours): Age limit " +
			"for stopped records and unheld conversations; 0 disables. " +
			"Read-only"),
			"the rejected over-ceiling environment is not pinned");
		assert(expected.includes("Store retention (hours):") &&
			expected.includes("current: 72"),
			"the stored retention wins");
		assert(expected.includes("Offload enabled: Enable bash " +
			"offloading. Read-only, set by PI_OFFLOAD.") &&
			expected.includes("current: false"),
			"the offload environment pins off");
		assert(expected.includes("Delegation gate:") &&
			expected.includes("current: false") &&
			!expected.includes("Delegation gate: Require a delegation " +
				"assessment before implementation tools. Read-only"),
			"the stored delegation flag is not pinned");
	});
});

test("settings: env vars pin rows and win the effective value", async () => {
	const dir = join(scratchDir(), "pin-agent");
	await withEnv({
		...ALL_ENV,
		PI_CODING_AGENT_DIR: dir,
		PI_DAEMON_GC_IDLE_HOURS: "99",
		PI_OFFLOAD: "off",
	}, () => {
		const rows = new DaemonSettingsPresenter().rows();
		const reap = rows.find((row) => row.id === "gcIdleHours")!;
		assertEq(reap.label, "Store retention (hours)");
		assertEq(reap.value, "99");
		assertEq(reap.description,
			"Age limit for stopped records and unheld conversations; " +
			"0 disables. Read-only, set by PI_DAEMON_GC_IDLE_HOURS.");
		assertEq(reap.values, undefined, "a pinned flag does not cycle");
		assertEq(reap.submenu, undefined, "a pinned number opens no editor");
		const offload = rows.find((row) => row.id === "offload.enabled")!;
		assertEq(offload.label, "Offload enabled");
		assertEq(offload.value, "false");
		assertEq(offload.description,
			"Enable bash offloading. Read-only, set by PI_OFFLOAD.");
	});
});

test("settings: non-TUI present lists the rows on stderr", async () => {
	const dir = join(scratchDir(), "list-fallback-agent");
	const lines: string[] = [];
	const real = console.error;
	console.error = (message?: unknown) => {
		lines.push(String(message));
	};
	try {
		await withEnv({ ...ALL_ENV, PI_CODING_AGENT_DIR: dir }, async () => {
			await new DaemonSettingsPresenter()
				.present(undefined, "cli", () => {});
		});
	} finally {
		console.error = real;
	}
	const text = lines.join("\n");
	assertMatches(text, /pi-daemon-settings:/);
	assertMatches(text, /Session reap idle \(hours\): .*current: 1/);
	assertMatches(text, /Store retention \(hours\): .*current: 168/);
	assertMatches(text, /Offload enabled: .*current: true/);
});

test("settings: TUI present renders the rows through ui.custom", async () => {
	const dir = join(scratchDir(), "view-agent");
	await withEnv({ ...ALL_ENV, PI_CODING_AGENT_DIR: dir }, async () => {
		let customCalls = 0;
		let rendered: string[] = [];
		const ui = {
			custom: async (render: any) => {
				customCalls++;
				const component = await render(
					{ requestRender() {} }, theme(), {}, () => {});
				rendered = component.render(100);
				return undefined;
			},
			notify: () => {},
		};
		await new DaemonSettingsPresenter()
			.present(ui as never, "tui", () => {});
		assertEq(customCalls, 1, "ui.custom used once");
		const text = rendered.join("\n");
		assertMatches(text, /Session reap idle/);
		assertMatches(text, /Store retention/);
		assertMatches(text, /Offload enabled/);
		assertMatches(text, /\btrue\b/);
	});
});

test("settings: a failing custom UI reports why above the listing",
	async () => {
	const dir = join(scratchDir(), "view-fail-agent");
	const notices: Array<{ message: string; kind: string }> = [];
	try {
		await withEnv({ ...ALL_ENV, PI_CODING_AGENT_DIR: dir }, async () => {
			const ui = {
				custom: async () => {
					throw new Error("boom");
				},
				notify: (message: string, kind: string) =>
					notices.push({ message, kind }),
			};
			await new DaemonSettingsPresenter()
				.present(ui as never, "tui", () => {});
		});
	} finally {
		/* nothing to restore */
	}
	assertEq(notices.length, 1, "one notice, not a silent fallback");
	assertEq(notices[0].kind, "error");
	assertEq(notices[0].message,
		"pi-daemon: settings presentation failed: boom\n\n" +
			DEFAULT_LISTING);
});

test("settings: store writes atomically and preserves keys", async () => {
	const dir = join(scratchDir(), "store-agent");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "settings.json");
	writeFileSync(file, JSON.stringify({
		theme: "dark",
		packages: ["git:x"],
		piDaemon: { offload: { enabled: false } },
	}, null, 2) + "\n");
	chmodSync(file, 0o600);
	await withEnv({ PI_CODING_AGENT_DIR: dir }, () => {
		const store = new SettingsStore();
		store.set("offload.enabled", true);
		store.set("gcIdleHours", 42);
	});
	const written = JSON.parse(readFileSync(file, "utf8"));
	assertEq(written.theme, "dark", "other top-level key preserved");
	assertEq(written.packages.join(","), "git:x", "packages preserved");
	assertEq(written.piDaemon.offload.enabled, true, "nested key written");
	assertEq(written.piDaemon.gcIdleHours, 42, "new key written");
	assertEq(sortedEntries(dir).join(","), "settings.json",
		"the sibling temporary is consumed, not left behind");
});

test("settings: store preserves the POSIX file mode", async () => {
	if (process.platform === "win32") {
		skip("POSIX owner/group/other mode bits");
	}
	const dir = join(scratchDir(), "mode-agent");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "settings.json");
	writeFileSync(file, JSON.stringify({ theme: "dark" }) + "\n");
	chmodSync(file, 0o600);
	await withEnv({ PI_CODING_AGENT_DIR: dir }, () => {
		new SettingsStore().set("gcIdleHours", 1);
	});
	assertEq(statSync(file).mode & 0o777, 0o600, "file mode preserved");
});

test("settings: an unreplaceable original is reported, never deleted",
	async () => {
	if (process.platform !== "win32") {
		skip("a POSIX directory owner replaces a read-only file");
	}
	const dir = join(scratchDir(), "readonly-agent");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "settings.json");
	writeFileSync(file, JSON.stringify({ theme: "dark" }) + "\n");
	chmodSync(file, 0o444);
	try {
		await withEnv({ PI_CODING_AGENT_DIR: dir }, () => {
			let threw = false;
			try {
				new SettingsStore().set("gcIdleHours", 3);
			} catch {
				threw = true;
			}
			assert(threw, "the failed replacement is reported");
			assertEq(JSON.parse(readFileSync(file, "utf8")).theme, "dark",
				"the original survives the failure");
			assertEq(sortedEntries(dir).join(","), "settings.json",
				"the temporary is discarded");
		});
	} finally {
		chmodSync(file, 0o600);
	}
});

test("settings: a corrupt file is reported, never overwritten", async () => {
	const dir = join(scratchDir(), "corrupt-agent");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "settings.json");
	writeFileSync(file, "{ not json");
	await withEnv({ PI_CODING_AGENT_DIR: dir }, () => {
		const store = new SettingsStore();
		let threw = false;
		try {
			store.set("gcIdleHours", 1);
		} catch {
			threw = true;
		}
		assert(threw, "corrupt file must report failure");
	});
	assertEq(readFileSync(file, "utf8"), "{ not json", "file untouched");
});

test("settings: the agent dir is resolved at call time", async () => {
	const first = join(scratchDir(), "late-a");
	const second = join(scratchDir(), "late-b");
	await withEnv({ PI_CODING_AGENT_DIR: first }, () => {
		new SettingsStore().set("gcIdleHours", 1);
	});
	await withEnv({ PI_CODING_AGENT_DIR: second }, () => {
		const store = new SettingsStore();
		assertEq(store.path(), join(second, "settings.json"));
		assertEq(store.section().gcIdleHours, undefined,
			"no bleed from the first directory");
	});
	assert(existsSync(join(first, "settings.json")), "first write landed");
});

test("settings: invalid input is rejected without persisting", async () => {
	const dir = join(scratchDir(), "invalid-agent");
	await withEnv({ PI_CODING_AGENT_DIR: dir }, () => {
		const presenter = new DaemonSettingsPresenter();
		const outcome = presenter.apply("gcIdleHours", "-5");
		assert("error" in outcome, "negative number rejected");
		const bad = presenter.apply("gcIdleHours", "nan");
		assert("error" in bad, "non-finite number rejected");
		const past = presenter.apply("gcIdleHours", "200");
		assert("error" in past, "a window past one week is refused");
		assert(!existsSync(join(dir, "settings.json")), "nothing persisted");
	});
});

test("settings: a value past the ceiling never wins the effective one",
	async () => {
	const dir = join(scratchDir(), "ceiling-agent");
	await withEnv({
		...ALL_ENV,
		PI_CODING_AGENT_DIR: dir,
		PI_DAEMON_GC_IDLE_HOURS: "9999",
	}, () => {
		const presenter = new DaemonSettingsPresenter();
		const store = presenter.rows().find((row) => row.id === "gcIdleHours")!;
		assertEq(store.value, "168", "the invalid pin falls through");
		assert(!store.label.includes("env-pinned"),
			"an invalid pin is not reported as pinned");
		const accepted = presenter.apply("sessionReapIdleHours", "0");
		assert("label" in accepted, "zero disables without a bound error");
	});
});

test("settings: retired watch rows are gone and cannot be written",
	async () => {
	const dir = join(scratchDir(), "retired-agent");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "settings.json"), JSON.stringify({
		piDaemon: { extWatch: false },
	}) + "\n");
	await withEnv({
		...ALL_ENV, PI_CODING_AGENT_DIR: dir, PI_PTYD_EXT_WATCH: "off",
	}, () => {
		const presenter = new DaemonSettingsPresenter();
		const ids = presenter.rows().map((row) => row.id);
		for (const retired of [
			"extWatch", "extWatchIntervalSeconds",
			"extWatchDebounceSeconds", "extWatchRoots",
		]) {
			assert(!ids.includes(retired), `${retired} is not offered`);
			const outcome = presenter.apply(retired, "on");
			assert("error" in outcome, `${retired} is refused`);
		}
	});
	const written = JSON.parse(
		readFileSync(join(dir, "settings.json"), "utf8"));
	assertEq(written.piDaemon.extWatch, false,
		"a legacy key stays untouched and ignored");
});

test("settings: reset removes only the piDaemon namespace", async () => {
	const dir = join(scratchDir(), "reset-agent");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "settings.json");
	writeFileSync(file, JSON.stringify({
		theme: "dark",
		piDaemon: { extWatch: false, offload: { enabled: false } },
	}, null, 2) + "\n");
	chmodSync(file, 0o640);
	await withEnv({ PI_CODING_AGENT_DIR: dir }, () => {
		new SettingsStore().reset();
	});
	const written = JSON.parse(readFileSync(file, "utf8"));
	assertEq(written.piDaemon, undefined, "piDaemon namespace deleted");
	assertEq(written.theme, "dark", "other top-level key preserved");
});

test("settings: reset preserves the POSIX file mode", async () => {
	if (process.platform === "win32") {
		skip("POSIX owner/group/other mode bits");
	}
	const dir = join(scratchDir(), "reset-mode-agent");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "settings.json");
	writeFileSync(file, JSON.stringify({ piDaemon: {} }) + "\n");
	chmodSync(file, 0o640);
	await withEnv({ PI_CODING_AGENT_DIR: dir }, () => {
		new SettingsStore().reset();
	});
	assertEq(statSync(file).mode & 0o777, 0o640, "file mode preserved");
});

test("settings: reset refuses a corrupt file", async () => {
	const dir = join(scratchDir(), "reset-corrupt-agent");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "settings.json");
	writeFileSync(file, "{ not json");
	await withEnv({ PI_CODING_AGENT_DIR: dir }, () => {
		let threw = false;
		try {
			new SettingsStore().reset();
		} catch {
			threw = true;
		}
		assert(threw, "reset must report a corrupt file");
	});
	assertEq(readFileSync(file, "utf8"), "{ not json", "file untouched");
});

test("settings: restoreDefaults clears the stored overrides", async () => {
	const dir = join(scratchDir(), "restore-agent");
	await withEnv({ ...ALL_ENV, PI_CODING_AGENT_DIR: dir }, () => {
		const store = new SettingsStore();
		store.set("offload.enabled", false);
		store.set("gcIdleHours", 7);
		const notices: Array<{ message: string; kind?: string }> = [];
		new DaemonSettingsPresenter(store).restoreDefaults(
			(message, kind) => notices.push({ message, kind }));
		assertEq(notices.length, 1, "one outcome notice");
		assertEq(notices[0].kind, "info", "success reported as info");
	});
	const written = JSON.parse(
		readFileSync(join(dir, "settings.json"), "utf8"));
	assertEq(written.piDaemon, undefined, "overrides cleared");
});

test("settings: the command restore argument clears the overrides",
	async () => {
	const pi = new FakePi();
	factory(pi as never);
	const command = pi.commands.get("daemon-settings") as {
		handler: (args: unknown, ctx: unknown) => Promise<void>;
	};
	for (const argument of ["restore", "reset"]) {
		const dir = join(scratchDir(), `command-${argument}-agent`);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "settings.json"), JSON.stringify({
			theme: "dark", piDaemon: { offload: { enabled: false } },
		}) + "\n");
		const notices: Array<{ message: string; kind?: string }> = [];
		await withEnv({ ...ALL_ENV, PI_CODING_AGENT_DIR: dir }, async () => {
			await command.handler(argument, {
				mode: "tui",
				ui: {
					notify: (message: string, kind?: string) =>
						notices.push({ message, kind }),
				},
			});
		});
		assertEq(notices.length, 1, `${argument}: one notice`);
		assertEq(notices[0].kind, "info", `${argument}: success reported`);
		const written = JSON.parse(
			readFileSync(join(dir, "settings.json"), "utf8"));
		assertEq(written.piDaemon, undefined, `${argument}: overrides cleared`);
		assertEq(written.theme, "dark", `${argument}: other keys preserved`);
	}
});

test("settings: the command persists a change and reports the save",
	async () => {
	const pi = new FakePi();
	factory(pi as never);
	const command = pi.commands.get("daemon-settings") as {
		description: string;
		handler: (args: unknown[], ctx: unknown) => Promise<void>;
	};
	assert(command !== undefined, "daemon-settings registered");
	assertEq(command.description, "Edit pi-daemon settings");
	const dir = join(scratchDir(), "command-agent");
	const notices: Array<{ message: string; kind?: string }> = [];
	await withEnv({ ...ALL_ENV, PI_CODING_AGENT_DIR: dir }, async () => {
		let view: DaemonSettingsView | undefined;
		const ctx = {
			mode: "tui",
			ui: {
				custom: async (render: any) => {
					view = render(
						{ requestRender() {} }, theme(), {}, () => {});
					return undefined;
				},
				notify: (message: string, kind?: string) => {
					notices.push({ message, kind });
				},
			},
		};
		await command.handler([], ctx);
		view!.activate("offload.enabled");
	});
	assertEq(notices.length, 1, "exactly one notice");
	assertEq(notices[0].kind, "info");
	assertEq(notices[0].message, "Saved Offload enabled.",
		"the notice promises no automatic reload");
	const written = JSON.parse(
		readFileSync(join(dir, "settings.json"), "utf8"));
	assertEq(written.piDaemon.offload.enabled, false, "change persisted");
});
test("settings: a row that throws on input is reported, not thrown",
	async () => {
	const dir = join(scratchDir(), "row-throw-agent");
	const notices: Array<{ message: string; kind?: string }> = [];
	await withEnv({ ...ALL_ENV, PI_CODING_AGENT_DIR: dir }, async () => {
		let view: DaemonSettingsView | undefined;
		const ui = {
			custom: async (render: any) => {
				view = render({ requestRender() {} }, theme(), {}, () => {});
				return undefined;
			},
			notify: (message: string, kind?: string) =>
				notices.push({ message, kind }),
		};
		const presenter = new DaemonSettingsPresenter();
		const rows = presenter.rows();
		rows[0].submenu = () => {
			throw new Error("Theme not initialized. Call initTheme() first.");
		};
		presenter.rows = () => rows;
		await presenter.present(ui as never, "tui", () => {});
		assert(view !== undefined, "the dock mounted");
		view!.activate(rows[0].id);
	});
	assertEq(notices.length, 1, "the build failure is reported once");
	assertEq(notices[0].kind, "error");
	assertMatches(notices[0].message, /Theme not initialized/);
});

test("settings: the resolver reads environment, stored, default in order",
	async () => {
	const spec = {
		...DAEMON_SETTINGS.find((c) => c.id === "transcriptGcAutomatic")!,
		env: [{ name: "PI_SETTINGS_SOURCE_TEST" }],
	};
	const resolver = new SettingResolver([spec]);
	await withEnv({ PI_SETTINGS_SOURCE_TEST: undefined }, () => {
		assertEq(resolver.resolve(spec.id,
			() => ({ transcriptGcAutomatic: true }))
			.value, true, "stored value");
		assertEq(resolver.resolve(spec.id, () => ({})).value, false,
			"default value");
		assertEq(resolver.resolve(spec.id,
			() => ({ transcriptGcAutomatic: "bad" }))
			.pinned, false, "invalid stored falls back");
	});
	await withEnv({ PI_SETTINGS_SOURCE_TEST: "" }, () => {
		const resolved = resolver.resolve(spec.id,
			() => ({ transcriptGcAutomatic: true }));
		assertEq(resolved.value, true, "an empty environment falls through");
		assertEq(resolved.pinned, false, "an empty environment is not pinned");
	});
	await withEnv({ PI_SETTINGS_SOURCE_TEST: "false" }, () => {
		const resolved = resolver.resolve(spec.id, () => ({}));
		assertEq(resolved.value, false, "environment wins");
		assertEq(resolved.pinned, true, "environment is pinned");
	});
	await withEnv({ PI_SETTINGS_SOURCE_TEST: "not-a-boolean" }, () => {
		assertEq(resolver.resolve(spec.id,
			() => ({ transcriptGcAutomatic: true })).value, true,
			"invalid environment falls through to stored");
	});
});

test("settings: daemon defaults are frozen and bounds resolve", async () => {
	assert(Object.isFrozen(DaemonPolicy.DEFAULTS), "defaults frozen");
	assert(Object.isFrozen(DaemonPolicy.BOUNDS), "bounds frozen");
	assertEq(Object.isFrozen(DaemonPolicy.ENV), true, "environment frozen");
	assertEq(DaemonPolicy.DEFAULTS.gcIdleHours,
		DaemonPolicy.STORE_RETENTION_MAX_HOURS,
		"retention default is its bound");
	await withEnv({ [DaemonPolicy.ENV.gcIdleHours]: "12" }, () => {
		const resolved = DaemonPolicy.resolve("gcIdleHours", () => undefined);
		assertEq(resolved.value, 12, "environment value");
		assertEq(resolved.pinned, true, "environment pinned");
	});
	await withEnv({ [DaemonPolicy.ENV.gcIdleHours]: "169" }, () => {
		const resolved = DaemonPolicy.resolve("gcIdleHours", () => undefined);
		assertEq(resolved.value, DaemonPolicy.STORE_RETENTION_MAX_HOURS,
			"over-bound environment falls back to the default");
		assertEq(resolved.pinned, false,
			"an invalid environment is not pinned");
	});
});

test("settings: the resolver owns the one precedence every reader uses",
	async () => {
	const section = { offload: { enabled: false } };
	const store = { section: () => section };
	const spec = {
		...DAEMON_SETTINGS.find((c) => c.id === "offload.enabled")!,
		env: [{ name: "PI_SETTINGS_FLAG_TEST" }],
	};
	const resolver = new SettingResolver([spec]);
	await withEnv({ PI_SETTINGS_FLAG_TEST: undefined }, () => {
		assertEq(resolver.resolve(spec.id, () => section).value, false,
			"stored flag");
	});
	await withEnv({ PI_SETTINGS_FLAG_TEST: "off" }, () => {
		const resolved = resolver.resolve(spec.id, () => section);
		assertEq(resolved.value, false, "off word");
		assertEq(resolved.pinned, true, "off word pins");
		assertEq(resolved.pinnedBy, "PI_SETTINGS_FLAG_TEST",
			"the pinning variable is reported");
	});
	await withEnv({ PI_SETTINGS_FLAG_TEST: "0" }, () => {
		assertEq(resolver.resolve(spec.id, () => section).value, true,
			"any non-empty value other than off is on");
	});
	await withEnv({
		[DelegationPolicy.ENV.bandPercent]: "101",
	}, () => {
		const policy = new DelegationPolicy(store);
		assertEq(policy.bandPercent(), DelegationPolicy.BAND_PERCENT,
			"over-limit percent falls back");
		const resolved = policy.resolveBand(
			() => ({ delegation: { bandPercent: 15 } }));
		assertEq(resolved.value, 15, "the invalid environment falls to stored");
		assertEq(resolved.pinned, false,
			"the invalid environment is not pinned");
	});
	await withEnv({ [DelegationPolicy.ENV.bandPercent]: "100" }, () => {
		assertEq(new DelegationPolicy(store).bandPercent(), 100,
			"the ceiling is inclusive");
	});
	await withEnv({
		[DelegationPolicy.ENV.largePercent]: "40",
	}, () => {
		assertEq(new DelegationPolicy(store).largePercent(), 40,
			"valid environment percent");
	});
});

test("settings: the catalogue exposes every policy default", () => {
	const presenter = new DaemonSettingsPresenter();
	const specs = presenter.specs();
	assertEq(presenter.rows().map((row) => row.id).join(","), ROW_IDS.join(","),
		"dock order");
	for (const key of Object.keys(DaemonPolicy.DEFAULTS) as Array<
		keyof typeof DaemonPolicy.DEFAULTS>) {
		const spec = specs.find((candidate) => candidate.id === key);
		assert(spec !== undefined, `${key} listed`);
		assertEq(spec.defaultValue, DaemonPolicy.DEFAULTS[key],
			`${key} reads the policy default`);
	}
	const offload = specs.find((spec) => spec.id === "offload.enabled");
	assertEq(offload?.defaultValue, OffloadPolicy.DEFAULTS.enabled,
		"offload reads its policy default");
	const delegation = specs.find((spec) => spec.id === "delegation.enabled");
	assertEq(delegation?.defaultValue, DelegationPolicy.DEFAULTS.enabled,
		"delegation reads its policy default");
});

test("settings: policy maps are frozen against writes", () => {
	const maps: Array<Record<string, unknown>> = [
		DaemonPolicy.DEFAULTS,
		DaemonPolicy.ENV,
		DaemonPolicy.BOUNDS,
		DelegationPolicy.DEFAULTS,
		DelegationPolicy.ENV,
		DelegationPolicy.BOUNDS,
		CommsPolicy.DEFAULTS,
		COMMS_FLOORS,
		OffloadPolicy.DEFAULTS,
		OffloadPolicy.ENV,
		RemotePolicy.DEFAULTS,
		RemotePolicy.ENV,
	];
	for (const map of maps) {
		assert(Object.isFrozen(map), "frozen");
		const key = Object.keys(map)[0];
		assertEq(Reflect.set(map, key, map[key]), false,
			"a frozen map refuses a write to an existing key");
		assertEq(Reflect.set(map, "gcIdleHours", 1), false,
			"a frozen map refuses a new key");
	}
	assertEq(OffloadPolicy.DEFAULTS.enabled, true, "offload stays enabled");
	assertEq(RemotePolicy.DEFAULTS.enabled, true, "remote stays enabled");
	assertEq(DaemonPolicy.DEFAULTS.gcIdleHours,
		DaemonPolicy.STORE_RETENTION_MAX_HOURS, "the write changed nothing");
	assertEq(COMMS_FLOORS.previewChars, 12, "the floor is still 12");
});

test("settings: delegation rereads a malformed and then valid section",
	async () => {
	let section: Record<string, unknown> = { delegation: "nope" };
	const policy = new DelegationPolicy({ section: () => section });
	await withEnv({ ...ALL_ENV }, () => {
		assertEq(policy.enabled(), true, "a malformed section keeps the gate");
		assertEq(policy.bandPercent(), DelegationPolicy.BAND_PERCENT,
			"a malformed section falls back");
		section = { delegation: { enabled: false, bandPercent: 40 } };
		assertEq(policy.enabled(), false, "the changed section is reread");
		assertEq(policy.bandPercent(), 40, "the changed percent is reread");
	});
});

test("settings: a stored flag spelling reaches the dock and the runtime",
	async () => {
	const dir = join(scratchDir(), "stored-flag-agent");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "settings.json"), JSON.stringify({
		piDaemon: { offload: { enabled: "off" } },
	}) + "\n");
	await withEnv({ ...ALL_ENV, PI_CODING_AGENT_DIR: dir }, () => {
		const row = new DaemonSettingsPresenter().rows()
			.find((candidate) => candidate.id === "offload.enabled")!;
		assertEq(row.value, "false", "the dock reads the stored spelling");
		assertEq(new OffloadPolicy(new SettingsStore()).enabled(), false,
			"the runtime reads the same stored spelling");
	});
});

test("settings: the editor validates accepted, invalid and bounded input",
	async () => {
	const dir = join(scratchDir(), "editor-agent");
	await withEnv({ ...ALL_ENV, PI_CODING_AGENT_DIR: dir }, () => {
		const notices: Array<{ message: string; kind: string }> = [];
		const done: string[] = [];
		const notify = (message: string, kind: string) =>
			notices.push({ message, kind });
		const presenter = new DaemonSettingsPresenter();
		const row = presenter.rows(notify)
			.find((candidate) => candidate.id === "gcIdleHours")!;
		const component = row.submenu!("168", (value) =>
			done.push(value ?? "cancel")) as unknown as {
			input: { setValue(value: string): void };
			handleInput(data: string): void;
		};
		const input = (component as unknown as {
			input: { setValue(value: string): void };
		}).input;
		input.setValue("-5");
		component.handleInput("\n");
		assertEq(notices.at(-1)?.message,
			"Store retention (hours): enter a finite number >= 0",
			"the exact invalid-number message");
		input.setValue("200");
		component.handleInput("\n");
		assertEq(notices.at(-1)?.message,
			"Store retention (hours): enter a value no greater than 168",
			"the exact over-bound message");
		input.setValue("2");
		component.handleInput("\n");
		assertEq(done.at(-1), "2", "an accepted value is handed back");
		const cancel = row.submenu!("168", (value) =>
			done.push(value ?? "cancel")) as unknown as {
			handleInput(data: string): void;
		};
		cancel.handleInput("\x1b");
		assertEq(done.at(-1), "cancel", "Escape cancels without a value");
		assert(!existsSync(join(dir, "settings.json")),
			"the editor itself persists nothing");
	});
});

test("settings: spec overrides reach rows and apply", async () => {
	const dir = join(scratchDir(), "override-specs-agent");
	await withEnv({ ...ALL_ENV, PI_CODING_AGENT_DIR: dir }, () => {
		const presenter = new DaemonSettingsPresenter();
		const stock = presenter.specs();
		presenter.specs = () => stock.map((spec) => spec.id === "gcIdleHours"
			? { ...spec, label: "Custom retention", defaultValue: 5, max: 10 }
			: spec);
		const row = presenter.rows()
			.find((candidate) => candidate.id === "gcIdleHours")!;
		assertEq(row.label, "Custom retention", "the overridden label renders");
		assertEq(row.value, "5", "the overridden default renders");
		const accepted = presenter.apply("gcIdleHours", "10");
		assert("label" in accepted, "the overridden ceiling accepts 10");
		const refused = presenter.apply("gcIdleHours", "11");
		assert("error" in refused, "the overridden ceiling refuses 11");
		assertEq(refused.error,
			"Custom retention: enter a value no greater than 10",
			"the overridden label and ceiling are used");
	});
	const written = JSON.parse(
		readFileSync(join(dir, "settings.json"), "utf8"));
	assertEq(written.piDaemon.gcIdleHours, 10, "the accepted value persisted");
});

test("settings: restore confirmation calls the presenter override",
	async () => {
	const dir = join(scratchDir(), "restore-callback-agent");
	await withEnv({ ...ALL_ENV, PI_CODING_AGENT_DIR: dir }, () => {
		const notices: Array<{ message: string; kind: string }> = [];
		let calls = 0;
		const presenter = new DaemonSettingsPresenter();
		presenter.restoreDefaults = (notify) => {
			calls++;
			notify?.("restored", "info");
		};
		const row = presenter.rows((message, kind) =>
			notices.push({ message, kind }))
			.find((candidate) => candidate.id === "restoreDefaults")!;
		const selector = row.submenu!("", () => {}) as unknown as {
			render(width: number): string[];
			handleInput(data: string): void;
		};
		const rendered = selector.render(100).join("\n");
		assert(rendered.includes("Restore default configuration?"),
			"the selector title");
		assert(rendered.includes("Restore defaults"), "the restore choice");
		assert(rendered.includes("Cancel"), "the cancel choice");
		selector.handleInput("\n");
		assertEq(calls, 1, "the first choice calls the presenter override");
		assertEq(notices.at(-1)?.message, "restored", "the override's notice");
		const cancel = row.submenu!("", () => {}) as unknown as {
			handleInput(data: string): void;
		};
		cancel.handleInput("j");
		cancel.handleInput("\n");
		assertEq(calls, 1, "Cancel does not restore");
	});
});

test("settings: an overridden load still guards writes", async () => {
	const dir = join(scratchDir(), "override-load-agent");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "settings.json");
	const original = JSON.stringify({
		theme: "dark", piDaemon: { gcIdleHours: 72 },
	}) + "\n";
	writeFileSync(file, original);
	class NullLoadStore extends SettingsStore {
		load(): Record<string, unknown> | null {
			return null;
		}
	}
	await withEnv({ PI_CODING_AGENT_DIR: dir }, () => {
		const store = new NullLoadStore();
		for (const write of [
			() => store.set("gcIdleHours", 1),
			() => store.reset(),
		]) {
			let threw = false;
			try {
				write();
			} catch {
				threw = true;
			}
			assert(threw, "the overridden loader refuses the write");
		}
	});
	assertEq(readFileSync(file, "utf8"), original,
		"the original bytes stayed intact");
});

test("settings: runtime percentages read the section eagerly", async () => {
	const section = { delegation: { bandPercent: 30 } };
	let reads = 0;
	const store = {
		section: () => {
			reads++;
			return section;
		},
	};
	const policy = new DelegationPolicy(store);
	await withEnv({
		...ALL_ENV,
		PI_DELEGATION_BAND_PERCENT: "40",
	}, () => {
		reads = 0;
		assertEq(policy.bandPercent(), 40, "the environment wins");
		assertEq(reads, 0, "a pinned row skips the stored read");
		reads = 0;
		let storedReads = 0;
		const resolved = policy.resolveBand(() => {
			storedReads++;
			return { delegation: { bandPercent: 30 } };
		});
		assertEq(resolved.value, 40, "the dock environment also wins");
		assertEq(resolved.pinned, true, "the dock environment is pinned");
		assertEq(storedReads, 0, "the dock skips the stored read");
	});
});

test("settings: a valid legacy env pins a row and wins the value", async () => {
	const dir = join(scratchDir(), "legacy-pin-agent");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "settings.json");
	writeFileSync(file, JSON.stringify({ piDaemon: {} }) + "\n");
	const overridden = (): DaemonSettingsPresenter => {
		const presenter = new DaemonSettingsPresenter();
		const stock = presenter.specs();
		presenter.specs = () => stock.map((spec) =>
			spec.id === "offload.enabled"
				? {
					...spec,
					env: [
						{ name: "PI_SETTINGS_LEGACY_MAIN" },
						{ name: "PI_SETTINGS_LEGACY_OLD" },
					],
				}
				: spec);
		return presenter;
	};
	await withEnv({
		...ALL_ENV,
		PI_CODING_AGENT_DIR: dir,
		PI_SETTINGS_LEGACY_MAIN: undefined,
		PI_SETTINGS_LEGACY_OLD: "on",
	}, () => {
		const row = overridden().rows()
			.find((candidate) => candidate.id === "offload.enabled")!;
		assertEq(row.value, "true", "the legacy environment supplies the value");
		assertEq(row.description,
			"Enable bash offloading. Read-only, set by " +
			"PI_SETTINGS_LEGACY_OLD.");
		assertEq(row.values, undefined, "a pinned row does not cycle");
	});
	writeFileSync(file, JSON.stringify({
		piDaemon: { offload: { enabled: false } },
	}) + "\n");
	await withEnv({
		...ALL_ENV,
		PI_CODING_AGENT_DIR: dir,
		PI_SETTINGS_LEGACY_MAIN: undefined,
		PI_SETTINGS_LEGACY_OLD: undefined,
	}, () => {
		const row = overridden().rows()
			.find((candidate) => candidate.id === "offload.enabled")!;
		assertEq(row.value, "false", "an unset legacy env leaves the stored value");
		assertEq(row.description, "Enable bash offloading",
			"an unset legacy env pins nothing");
	});
});

test("settings: the command edits a numeric row and reports the save",
	async () => {
	const dir = join(scratchDir(), "command-number-agent");
	const pi = new FakePi();
	factory(pi as never);
	const command = pi.commands.get("daemon-settings") as {
		handler: (args: unknown, ctx: unknown) => Promise<void>;
	};
	const notices: Array<{ message: string; kind?: string }> = [];
	await withEnv({ ...ALL_ENV, PI_CODING_AGENT_DIR: dir }, async () => {
		let view: DaemonSettingsView | undefined;
		const ctx = {
			mode: "tui",
			ui: {
				custom: async (render: any) => {
					view = render(
						{ requestRender() {} }, theme(), {}, () => {});
					return undefined;
				},
				notify: (message: string, kind?: string) =>
					notices.push({ message, kind }),
			},
		};
		await command.handler([], ctx);
		view!.activate("gcIdleHours");
		const pane = view!.openPane() as unknown as {
			input: { getValue(): string; setValue(value: string): void };
		};
		assert(pane !== undefined, "the numeric row opened an editor");
		assertEq(pane.input.getValue(), "168",
			"the editor is seeded with the current value");
		pane.input.setValue("2");
		view!.handleInput("\r");
		assertEq(view!.openPane(), undefined, "the pane closed after the save");
	});
	assertEq(notices.length, 1, "exactly one notice");
	assertEq(notices[0].kind, "info", "success reported as info");
	assertEq(notices[0].message, "Saved Store retention (hours).",
		"the numeric change is reported");
	const written = JSON.parse(
		readFileSync(join(dir, "settings.json"), "utf8"));
	assertEq(written.piDaemon.gcIdleHours, 2, "the numeric change persisted");
});

test("settings: a value under the floor is refused, not clamped",
	async () => {
	const dir = join(scratchDir(), "floor-agent");
	await withEnv({ ...ALL_ENV, PI_CODING_AGENT_DIR: dir }, () => {
		const notices: Array<{ message: string; kind: string }> = [];
		const notify = (message: string, kind: string) =>
			notices.push({ message, kind });
		const presenter = new DaemonSettingsPresenter();
		const row = presenter.rows(notify)
			.find((candidate) => candidate.id === "comms.previewChars")!;
		const component = row.submenu!("96", () => {}) as unknown as {
			input: { setValue(value: string): void };
			handleInput(data: string): void;
		};
		component.input.setValue("5");
		component.handleInput("\n");
		assertEq(notices.at(-1)?.message,
			"Preview length (characters): enter a value of at least 12",
			"the floor message names the unit-bearing label");
		assert(!existsSync(join(dir, "settings.json")), "nothing persisted");
	});
});

test("settings: the receiver's tuning arrives in milliseconds", async () => {
	const dir = join(scratchDir(), "comms-units");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "settings.json"), JSON.stringify({
		piDaemon: {
			comms: {
				holdSeconds: 45,
				retryInitialSeconds: 2,
				retryMaxSeconds: 37,
			},
		},
	}) + "\n");
	await withEnv({ ...ALL_ENV, PI_CODING_AGENT_DIR: dir }, () => {
		const wired = deliveryFromSeconds(
			new CommsPolicy(new SettingsStore()).settings());
		assertEq(wired.holdMs, 45_000, "the hold reaches the loop in ms");
		assertEq(wired.retryInitialMs, 2_000, "the first retry in ms");
		assertEq(wired.retryMaxMs, 37_000, "the retry ceiling in ms");
	});
});

test("settings: the dock shows the value the runtime uses", async () => {
	const dir = join(scratchDir(), "parity-agent");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "settings.json");
	const cases: Array<[Record<string, unknown>, string, unknown]> = [
		[{ offload: { enabled: "false" } }, "offload.enabled", false],
		[{ offload: { enabled: "0" } }, "offload.enabled", false],
		[{ offload: { enabled: "no" } }, "offload.enabled", false],
		[{ remoteGuard: { enabled: "false" } }, "remoteGuard.enabled", false],
		[{ comms: { holdMs: 1500 } }, "comms.holdSeconds", 2],
		[{ comms: { previewChars: 5 } }, "comms.previewChars", 12],
		[{ comms: { retryInitialSeconds: 10, retryMaxSeconds: 5 } },
			"comms.retryMaxSeconds", 10],
		[{ comms: { holdSeconds: 1.5 } }, "comms.holdSeconds", 60],
		[{ gcIdleHours: 200 }, "gcIdleHours", 168],
	];
	for (const [section, id, expected] of cases) {
		writeFileSync(file, JSON.stringify({ piDaemon: section }) + "\n");
		await withEnv({ ...ALL_ENV, PI_CODING_AGENT_DIR: dir }, () => {
			const row = new DaemonSettingsPresenter().rows()
				.find((candidate) => candidate.id === id)!;
			const runtime = id === "offload.enabled"
				? new OffloadPolicy(new SettingsStore()).enabled()
				: id === "remoteGuard.enabled"
				? new RemotePolicy(new SettingsStore()).enabled()
				: id === "gcIdleHours"
					? DaemonPolicy.resolve(id,
						() => (section as Record<string, unknown>)).value
					: (new CommsPolicy(new SettingsStore())
						.settings() as unknown as Record<string, unknown>)
						[id.slice("comms.".length)];
			assertEq(row.value, String(runtime),
				`${id} shows the runtime value`);
			assertEq(row.value, String(expected), `${id} effective value`);
		});
	}
	for (const [raw, expected] of [["0", true], ["disabled", true],
		["off", false]] as Array<[string, boolean]>) {
		await withEnv({ ...ALL_ENV, PI_CODING_AGENT_DIR: dir,
			PI_DELEGATION_GATE: raw }, () => {
			writeFileSync(file, JSON.stringify({ piDaemon: {} }) + "\n");
			const row = new DaemonSettingsPresenter().rows()
				.find((candidate) => candidate.id === "delegation.enabled")!;
			assertEq(row.value, String(expected),
				`PI_DELEGATION_GATE=${raw} shows the runtime value`);
			assertEq(new DelegationPolicy(new SettingsStore()).enabled(),
				expected, `PI_DELEGATION_GATE=${raw} runtime`);
			assertEq(row.description,
				"Require a delegation assessment before implementation " +
				"tools. Read-only, set by PI_DELEGATION_GATE.");
		});
	}
});

test("settings: every declared variable is canonical and unique", () => {
	const names = DAEMON_SETTINGS
		.flatMap((spec) => spec.env ?? [])
		.map((entry) => entry.name);
	for (const name of names) {
		assert(/^[A-Z][A-Z0-9_]*$/.test(name), `${name} is canonical`);
	}
	assertEq(new Set(names).size, names.length, "no variable is declared twice");
});

test("settings: the dock refuses a floor that follows another row",
	async () => {
	const dir = join(scratchDir(), "floor-of-agent");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "settings.json");
	writeFileSync(file, JSON.stringify({
		piDaemon: { comms: { retryInitialSeconds: 10 } },
	}) + "\n");
	const before = readFileSync(file, "utf8");
	const notices: Array<{ message: string; kind?: string }> = [];
	let view: DaemonSettingsView | undefined;
	await withEnv({ ...ALL_ENV, PI_CODING_AGENT_DIR: dir }, async () => {
		await new DaemonSettingsPresenter().present({
			custom: async (render: any) => {
				view = render({ requestRender() {} }, theme(), {}, () => {});
				return undefined;
			},
			notify: (message: string, kind?: string) =>
				notices.push({ message, kind }),
		} as never, "tui", () => {});
		view!.activate("comms.retryMaxSeconds");
		const pane = view!.openPane() as unknown as {
			input: { setValue(value: string): void };
		};
		pane.input.setValue("5");
		view!.handleInput("\r");
	});
	assertEq(notices.length, 1, "the refusal is reported once");
	assertEq(notices[0].kind, "error");
	assertEq(notices[0].message,
		"Maximum retry delay (seconds): enter a value of at least 10");
	assert(view!.openPane() !== undefined, "the pane stays open");
	assertEq(readFileSync(file, "utf8"), before, "nothing persisted");
});

test("settings: a selected row draws pi's cursor", async () => {
	const dir = join(scratchDir(), "cursor-agent");
	await withEnv({ ...ALL_ENV, PI_CODING_AGENT_DIR: dir }, async () => {
		let rendered: string[] = [];
		const ui = {
			custom: async (render: any) => {
				const component = await render(
					{ requestRender() {} }, theme(), {}, () => {});
				rendered = component.render(80);
				return undefined;
			},
			notify: () => {},
		};
		await new DaemonSettingsPresenter().present(ui as never, "tui", () => {});
		const line = rendered.find((text) =>
			text.includes("Session reap idle")) ?? "";
		assertMatches(line, /→ /, "the selected row carries the cursor");
	});
});

test("settings: the command cancel keeps bytes and restore clears it",
	async () => {
	const dir = join(scratchDir(), "command-restore-agent");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "settings.json");
	const original = JSON.stringify({
		theme: "dark",
		keep: { nested: true },
		piDaemon: { offload: { enabled: false } },
	}) + "\n";
	writeFileSync(file, original);
	const pi = new FakePi();
	factory(pi as never);
	const command = pi.commands.get("daemon-settings") as {
		handler: (args: unknown, ctx: unknown) => Promise<void>;
	};
	const notices: Array<{ message: string; kind?: string }> = [];
	const open = async (): Promise<DaemonSettingsView> => {
		let view: DaemonSettingsView | undefined;
		await command.handler([], {
			mode: "tui",
			ui: {
				custom: async (render: any) => {
					view = render(
						{ requestRender() {} }, theme(), {}, () => {});
					return undefined;
				},
				notify: (message: string, kind?: string) =>
					notices.push({ message, kind }),
			},
		});
		return view!;
	};
	await withEnv({ ...ALL_ENV, PI_CODING_AGENT_DIR: dir }, async () => {
		const cancel = await open();
		cancel.activate("restoreDefaults");
		cancel.handleInput("\x1b");
	});
	assertEq(readFileSync(file, "utf8"), original,
		"Cancel leaves the original bytes");
	assertEq(notices.length, 0, "Cancel reports nothing");
	await withEnv({ ...ALL_ENV, PI_CODING_AGENT_DIR: dir }, async () => {
		const restore = await open();
		restore.activate("restoreDefaults");
		restore.handleInput("\n");
	});
	assertEq(notices.length, 1, "the restore reports exactly once");
	assertEq(notices[0].kind, "info", "the restore is reported as info");
	assertEq(notices[0].message,
		"Restored pi-daemon default configuration; options pinned by an " +
			"environment variable still win.",
		"the exact restore notice");
	const written = JSON.parse(readFileSync(file, "utf8"));
	assertEq(written.piDaemon, undefined, "the namespace is removed");
	assertEq(written.theme, "dark", "the sibling theme key is preserved");
	assertEq(written.keep.nested, true, "nested sibling keys are preserved");
});
