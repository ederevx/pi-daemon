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
import type { DaemonSettingsView } from "../../pi/extensions/settings/view.ts";
import { default as factory } from "../../pi/extensions/daemon.ts";

const ROW_IDS = [
	"sessionReapIdleHours",
	"gcIdleHours",
	"reloadSignalGraceSeconds",
	"transcriptIndex",
	"transcriptIndexIntervalSeconds",
	"transcriptIndexMaxMb",
	"transcriptIndexMaxLineMb",
	"offload.enabled",
	"delegation.enabled",
	"delegation.bandPercent",
	"delegation.largePercent",
	"restoreDefaults",
];

const DEFAULT_LISTING = [
	"pi-daemon-settings:",
	"  Session reap idle (h): Ask detached model-idle hosted sessions " +
		"to exit after this many hours; 0 disables — current: 1",
	"  Store retention (h): Age limit for stopped records and unheld " +
		"conversations; 0 disables — current: 168",
	"  Reload signal grace: Wait for an in-session reload signal before " +
		"typing /reload — current: 2",
	"  Conversation index: Keep a .jsonl.idx sidecar so a reader avoids " +
		"a full parse — current: on",
	"  Conversation index interval: Index poll cadence — current: 3",
	"  Conversation index cap (MB): Skip/rebuild an index larger than " +
		"this — current: 4",
	"  Conversation index max line (MB): Longest conversation line to " +
		"cover — current: 16",
	"  Offload enabled: Enable bash offloading — current: on",
	"  Delegation gate: Require a delegation assessment before " +
		"implementation tools — current: on",
	"  Delegation band (%): Ask again after the work grows by this share " +
		"of the model's window; 0 asks once — current: 10",
	"  Delegation size (%): Split a task only once the context in use " +
		"reaches this share of the model's window; 0 counts every task as " +
		"large — current: 25",
	"  Restore default configuration: Delete the stored piDaemon " +
		"overrides and return every option to its built-in default. Options " +
		"pinned by an environment variable still win. — current: ",
].join("\n");

/** The daemon-owned and extension-owned env vars, cleared for hermetic
 *  default-value assertions. */
const ALL_ENV = {
	PI_DAEMON_SESSION_REAP_IDLE_HOURS: undefined,
	PI_DAEMON_GC_IDLE_HOURS: undefined,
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
		assertEq((offload.values ?? []).join(","), "off,on",
			"flag cycles off/on");
		assertEq(offload.value, "on", "offload default is on");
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
		["sessionReapIdleHours", "Session reap idle (h)",
			"Ask detached model-idle hosted sessions to exit after this " +
				"many hours; 0 disables", "1", null],
		["gcIdleHours", "Store retention (h)",
			"Age limit for stopped records and unheld conversations; " +
				"0 disables", "168", null],
		["reloadSignalGraceSeconds", "Reload signal grace",
			"Wait for an in-session reload signal before typing /reload",
			"2", null],
		["transcriptIndex", "Conversation index",
			"Keep a .jsonl.idx sidecar so a reader avoids a full parse",
			"on", ["off", "on"]],
		["transcriptIndexIntervalSeconds", "Conversation index interval",
			"Index poll cadence", "3", null],
		["transcriptIndexMaxMb", "Conversation index cap (MB)",
			"Skip/rebuild an index larger than this", "4", null],
		["transcriptIndexMaxLineMb",
			"Conversation index max line (MB)",
			"Longest conversation line to cover", "16", null],
		["offload.enabled", "Offload enabled", "Enable bash offloading",
			"on", ["off", "on"]],
		["delegation.enabled", "Delegation gate",
			"Require a delegation assessment before implementation tools",
			"on", ["off", "on"]],
		["delegation.bandPercent", "Delegation band (%)",
			"Ask again after the work grows by this share of the model's " +
				"window; 0 asks once", "10", null],
		["delegation.largePercent", "Delegation size (%)",
			"Split a task only once the context in use reaches this share " +
				"of the model's window; 0 counts every task as large",
			"25", null],
		["restoreDefaults", "Restore default configuration",
			"Delete the stored piDaemon overrides and return every option " +
				"to its built-in default. Options pinned by an environment " +
				"variable still win.", "", null],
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
		.replace("Offload enabled: Enable bash offloading — current: on",
			"Offload enabled (env-pinned): Enable bash offloading " +
				"— current: off")
		.replace("Delegation gate: Require a delegation assessment " +
			"before implementation tools — current: on",
			"Delegation gate: Require a delegation assessment " +
				"before implementation tools — current: off");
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
		assert(!expected.includes("Store retention (h) (env-pinned)"),
			"the rejected over-ceiling environment is not pinned");
		assert(expected.includes("Store retention (h):") &&
			expected.includes("current: 72"),
			"the stored retention wins");
		assert(expected.includes("Offload enabled (env-pinned):") &&
			expected.includes("current: off"),
			"the offload environment pins off");
		assert(expected.includes("Delegation gate:") &&
			expected.includes("current: off") &&
			!expected.includes("Delegation gate (env-pinned):"),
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
		assertEq(reap.label, "Store retention (h) (env-pinned)");
		assertEq(reap.value, "99");
		const offload = rows.find((row) => row.id === "offload.enabled")!;
		assertEq(offload.label, "Offload enabled (env-pinned)");
		assertEq(offload.value, "off");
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
	assertMatches(text, /Session reap idle \(h\): .*current: 1/);
	assertMatches(text, /Store retention \(h\): .*current: 168/);
	assertMatches(text, /Offload enabled: .*current: on/);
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
		assertMatches(text, /\bon\b/);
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
		view!.selectItem("offload.enabled");
		view!.handleInput("\r");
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
		view!.selectItem(rows[0].id);
		view!.handleInput("\r");
	});
	assertEq(notices.length, 1, "the build failure is reported once");
	assertEq(notices[0].kind, "error");
	assertMatches(notices[0].message, /Theme not initialized/);
});
