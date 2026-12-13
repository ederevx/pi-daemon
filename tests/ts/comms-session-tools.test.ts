/**
 * pi-daemon — the session-reach tools over agent-comms.
 *
 * The tools are a thin argv surface over `pi/bin/pi-comms session ...`, so
 * the tests drive them against the stub CLI: each one's argv is checked,
 * and the session wait's own chain of holds is checked page by page — what
 * it streams, the waiting state it publishes, and the ways it ends early
 * without running a command.
 */

import { join, resolve } from "node:path";

import { test, assert, assertEq, withEnv, scratchDir } from "./harness.ts";
import { ProcessRunner } from "../../pi/extensions/daemon.ts";
import { CommsCli } from "../../pi/extensions/comms/client.ts";
import { CommsArgv } from "../../pi/extensions/comms/protocol.ts";
import {
	CommsSessionTools,
} from "../../pi/extensions/comms/session-tools.ts";
import { SessionWaitFeed } from "../../pi/extensions/comms/session-wait-feed.ts";
import type { WaitFeedLimits } from "../../pi/extensions/comms/session-wait-feed.ts";
import { CommsProgressFeed } from "../../pi/extensions/comms/progress-feed.ts";
import { execProcess, recorded, stub } from "./comms-stub.ts";

/** Minimal ExtensionAPI stand-in, as the other extension tests use. */
class FakePi {
	readonly tools = new Map<string, any>();

	registerTool(definition: any): void {
		this.tools.set(definition.name, definition);
	}
}

/** One canned invocation for the stub CLI. */
function invocation(
	stdout: unknown,
	exit = 0,
	extra: Record<string, string> = {},
): Record<string, string> {
	return {
		PI_COMMS_AGENT_ID: "pi-test",
		PI_COMMS_BIN: stub(),
		STUB_LOG: join(scratchDir(),
			`stub-${Math.random().toString(16).slice(2)}.log`),
		STUB_STDOUT: stdout === undefined ? "" : JSON.stringify(stdout),
		STUB_STDERR: "",
		STUB_EXIT: String(exit),
		...extra,
	};
}

/** One `session` answer per held page, as the stub hands them out. */
function scripted(
	...answers: Array<{ page: Record<string, unknown>; exit?: number }>
): Record<string, string> {
	return {
		STUB_STATE: join(scratchDir(),
			`stub-state-${Math.random().toString(16).slice(2)}.json`),
		STUB_ANSWERS: JSON.stringify({
			session: answers.map(({ page, exit }) => ({
				stdout: page, exit: exit ?? 0,
			})),
		}),
	};
}

/** Run one session tool: the options it owns, and the context it runs in. */
async function call(
	name: string,
	params: Record<string, unknown>,
	options: Record<string, unknown> = {},
	run: {
		signal?: AbortSignal;
		onUpdate?: (update: {
			content: Array<{ type: "text"; text: string }>;
			details: Record<string, unknown>;
		}) => void;
		ctx?: Record<string, unknown>;
	} = {},
	pis: FakePi = new FakePi(),
): Promise<any> {
	new CommsSessionTools(
		new CommsCli(new ProcessRunner(execProcess)),
		options as never,
	).register(pis as never);
	const tool = pis.tools.get(name);
	return tool.execute("call1", params, run.signal, run.onUpdate, {
		cwd: scratchDir(),
		...run.ctx,
	});
}

test("comms_sessions: a live listing runs `session list`", async () => {
	const env = invocation({ status: "ok", sessions: [], stopped: 2 });
	await withEnv(env, async () => {
		const result = await call("comms_sessions", {});
		assert(!result.isError, "not an error");
		assertEq(recorded(env.STUB_LOG)[0].join(" "),
			"--format json --agent pi-test session list",
			"the live listing argv");
	});
});

test("comms_sessions: all and view reach the CLI as named options", async () => {
	const env = invocation({ status: "ok", conversations: [] });
	await withEnv(env, async () => {
		await call("comms_sessions", { view: "conversations", dir: "/srv/a",
			limit: 5, after: "c1" });
		await call("comms_sessions", { all: true });
		const calls = recorded(env.STUB_LOG);
		assertEq(calls[0].join(" "),
			"--format json --agent pi-test session conversations " +
			`--dir=${resolve("/srv/a")} --limit=5 --after=c1`,
			"the conversations argv");
		assertEq(calls[1].join(" "),
			"--format json --agent pi-test session list --all",
			"the listing with ended records");
	});
});

test("comms_sessions: a relative directory is resolved here", async () => {
	const env = invocation({ status: "ok", conversations: [] });
	await withEnv(env, async () => {
		await call("comms_sessions", { view: "conversations", dir: "sub" });
		assert(recorded(env.STUB_LOG)[0].join(" ")
			.includes(`--dir=${join(scratchDir(), "sub")}`),
			"resolved against cwd");
	});
});

test("comms_sessions: an oversized answer ends with the session notice", async () => {
	const answer = { status: "ok", sessions: [{ name: "x".repeat(60001) }] };
	const env = invocation(answer);
	await withEnv(env, async () => {
		const result = await call("comms_sessions", {});
		assert((result.content[0].text as string).endsWith("\n… truncated"),
			"the session notice carries no length");
	});
});

test("comms_reach: each target spelling reaches the CLI", async () => {
	const env = invocation({ status: "hosted", name: "pi-new" });
	await withEnv(env, async () => {
		await call("comms_reach", { sessionId: "s1", dir: "/srv/a" });
		await call("comms_reach", { name: "pi-a" });
		await call("comms_reach", { action: "stop", name: "pi-a" });
		const calls = recorded(env.STUB_LOG);
		assertEq(calls[0].join(" "),
			"--format json --agent pi-test session open --id=s1 --dir=/srv/a",
			"opened by id");
		assertEq(calls[1].join(" "),
			"--format json --agent pi-test session open --name=pi-a",
			"opened by name");
		assertEq(calls[2].join(" "),
			"--format json --agent pi-test session stop pi-a",
			"stopped by name");
	});
});

test("comms_reach: a target is required and never guessed", async () => {
	const env = invocation({ status: "hosted" });
	await withEnv(env, async () => {
		const none = await call("comms_reach", {});
		assert(none.isError, "no target is a tool error");
		const two = await call("comms_reach", { name: "a", file: "/b" });
		assert(two.isError, "two targets are a tool error");
		const stop = await call("comms_reach", { action: "stop" });
		assert(stop.isError, "a stop needs its name");
		assertEq(recorded(env.STUB_LOG).length, 0, "the CLI never ran");
	});
});

test("comms_reach: a stopped name the node has no record of is marked", async () => {
	const absent = invocation({ error: "no-session", code: -32602 }, 5,
		{ STUB_STDERR: "pi-comms: no-session [code -32602]\n" });
	await withEnv(absent, async () => {
		const result = await call("comms_reach", { action: "stop", name: "ghost" });
		assert(result.isError, "a refused stop is an error");
		assertEq(result.details.reach.error, "no-session", "the code is kept");
	});
	const unreachable = invocation({ error: "peer-unreachable", code: -32603 }, 5,
		{ STUB_STDERR: "pi-comms: peer-unreachable [code -32603]\n" });
	await withEnv(unreachable, async () => {
		const result = await call("comms_reach", { action: "stop", name: "ghost" });
		assert(result.isError, "a failed stop is an error");
		assertEq(result.details.reach.error, undefined,
			"another failure is not that code");
	});
});

test("comms_input: the text travels exactly as given", async () => {
	const env = invocation({ status: "ok", bytes: 3 });
	await withEnv(env, async () => {
		const result = await call("comms_input",
			{ name: "pi-a", text: "hi\r" });
		assert(!result.isError, "not an error");
		// The Enter a terminal would send: the byte itself, not an escape.
		assertEq(JSON.stringify(recorded(env.STUB_LOG)[0].slice(4)),
			JSON.stringify(["session", "input", "pi-a", "--text=hi\r"]),
			"the input argv");
	});
});

/** One observation cursor, as the service writes it. */
function cursorAt(run: number, seq: number, targetRun = run) {
	return {
		version: 2, nodeId: "node-a", name: "pi-a", generation: "g1",
		run, seq, targetRun,
	};
}

/** The shipped feed window, narrowed to one line width. */
function feedLimits(lineChars: number): WaitFeedLimits {
	return { lineChars, liveLines: 9, historyLines: 40 };
}

/** One activity page: a run that reports the tool it is running. */
function activityAt(
	id: number,
	tool: string,
	detail: string | undefined,
	run = 1,
	seq = 5,
	state: "busy" | "waiting" = "busy",
) {
	return { status: "ok", name: "pi-a", nodeId: "node-a", state,
		started: true, cursor: cursorAt(run, seq),
		activity: { id, tool, detail, run }, maxWaitMs: 60000 };
}

test("comms_session_wait: a wait without a cursor starts now and holds from the page's cursor", async () => {
	const first = { status: "ok", name: "pi-a", nodeId: "node-a",
		state: "busy", started: true, cursor: cursorAt(1, 2), maxWaitMs: 60000 };
	const second = { status: "ok", name: "pi-a", nodeId: "node-a",
		state: "idle", origin: "settled", started: true, outcome: "settled",
		cursor: cursorAt(1, 3) };
	const env = invocation(undefined, 0,
		scripted({ page: first }, { page: second }));
	await withEnv(env, async () => {
		const result = await call("comms_session_wait", { name: "pi-a" });
		assert(!result.isError, "not an error");
		const calls = recorded(env.STUB_LOG);
		assertEq(calls[0].join(" "),
			"--format json --agent pi-test session wait pi-a",
			"a wait without a cursor starts now");
		assert(calls[1].includes(
			`--cursor=${JSON.stringify(first.cursor)}`),
			"the second hold continues from the observation");
		assert(calls[1].some((arg) => arg.startsWith("--timeout-ms=")),
			"bounded by the service's own limit");
		assertEq(result.structuredContent.status, "settled",
			"the completion settles the run");
	});
});

test("comms_session_wait: a given cursor is sent as JSON on the first hold", async () => {
	const cursor = cursorAt(2, 5, 2);
	const env = invocation(undefined, 0, scripted({ page: {
		status: "ended", name: "pi-a", nodeId: "node-a", state: "idle",
		started: true, reason: "exit", cursor } }));
	await withEnv(env, async () => {
		const result = await call("comms_session_wait",
			{ name: "pi-a", cursor });
		assertEq(recorded(env.STUB_LOG)[0].join(" "),
			`--format json --agent pi-test session wait pi-a ` +
			`--cursor=${JSON.stringify(cursor)}`, "the cursor argv");
		assert(!result.isError, "not an error");
	});
});

test("comms_session_wait: the run's completion settles the wait", async () => {
	const busy = { status: "ok", name: "pi-a", nodeId: "node-a",
		state: "busy", started: true, cursor: cursorAt(2, 7),
		maxWaitMs: 60000 };
	const idle = { status: "ok", name: "pi-a", nodeId: "node-a",
		state: "idle", origin: "settled", started: true, outcome: "settled",
		cursor: cursorAt(2, 8) };
	const env = invocation(undefined, 0,
		scripted({ page: busy }, { page: idle }));
	await withEnv(env, async () => {
		const result = await call("comms_session_wait", { name: "pi-a" });
		const text = result.content[0].text as string;
		assert(text.includes("pi-a settled"), "the status line");
		assert(text.includes("busy"), "the state it held in");
		assert(text.includes("The observed run settled"),
			"the requested run is what settled");
		assert(text.includes("No worker report is implied"),
			"silence is not a report");
		assertEq(result.structuredContent.state, "idle", "the last state");
		assertEq(result.structuredContent.status, "settled", "settled");
		assertEq(result.structuredContent.started, true,
			"the observed run started");
	});
});

test("comms_session_wait: an interrupted run aborts rather than settling", async () => {
	const aborted = { status: "ok", name: "pi-a", nodeId: "node-a",
		state: "idle", origin: "settled", started: true, outcome: "aborted",
		cursor: cursorAt(3, 9) };
	const env = invocation(undefined, 0, scripted({ page: aborted }));
	await withEnv(env, async () => {
		const result = await call("comms_session_wait", { name: "pi-a" });
		assertEq(result.structuredContent.status, "aborted", "aborted");
		assert((result.content[0].text as string).includes("aborted"),
			"the abort is reported");
	});
});

test("comms_session_wait: an idle session that does nothing holds until the deadline", async () => {
	const idle = { status: "timed-out", name: "pi-a", nodeId: "node-a",
		state: "idle", started: false, reason: "not-started",
		cursor: cursorAt(0, 1, 1) };
	const env = invocation(undefined, 0,
		scripted({ page: idle, exit: 3 }, { page: idle, exit: 3 }));
	await withEnv(env, async () => {
		const result = await call("comms_session_wait",
			{ name: "pi-a", timeoutSeconds: 1 });
		assert(!result.isError, "a wait that ran out is not an error");
		assertEq(result.structuredContent.status, "timed-out", "timed out");
		assert(result.structuredContent.cursor, "the cursor continues it");
		assertEq(result.structuredContent.started, false,
			"the requested run has not started");
	});
});

test("comms_session_wait: an ended run ends the wait", async () => {
	const env = invocation(undefined, 0, scripted({ page: {
		status: "ended", name: "pi-a", nodeId: "node-a", state: "idle",
		started: true, reason: "died", verdict: "died-mid-run",
		cursor: cursorAt(1, 4) } }));
	await withEnv(env, async () => {
		const result = await call("comms_session_wait", { name: "pi-a" });
		const text = result.content[0].text as string;
		assert(text.includes("The run ended: died"), "the ending");
		assert(text.includes("died-mid-run"), "the verdict");
		assertEq(result.structuredContent.status, "ended", "ended");
	});
});

test("comms_session_wait: a name that changed hands ends rather than follows", async () => {
	const env = invocation(undefined, 0, scripted({ page: {
		status: "ended", name: "pi-a", nodeId: "node-a", state: "busy",
		started: true, reason: "replaced", cursor: cursorAt(4, 11) } }));
	await withEnv(env, async () => {
		const result = await call("comms_session_wait", { name: "pi-a" });
		assertEq(result.structuredContent.status, "ended", "ended");
		assertEq(result.structuredContent.reason, "replaced",
			"the successor is not this run");
	});
});

test("comms_session_wait: a foreign ending never settles this wait", async () => {
	const first = { status: "ok", name: "pi-a", nodeId: "node-a",
		state: "busy", started: true, cursor: cursorAt(1, 2), maxWaitMs: 60000 };
	const cursors: Array<ReturnType<typeof cursorAt> | undefined> = [
		{ ...cursorAt(2, 9, 2), nodeId: "node-b" },
		undefined,
	];
	for (const foreignCursor of cursors) {
		const stranger = { status: "ended", name: "pi-a", nodeId: "node-b",
			state: "idle", started: true, reason: "exit", verdict: "stranger",
			...(foreignCursor ? { cursor: foreignCursor } : {}) };
		const env = invocation(undefined, 0,
			scripted({ page: first }, { page: stranger }));
		await withEnv(env, async () => {
			const result = await call("comms_session_wait", { name: "pi-a" });
			assertEq(result.isError, true, "a foreign page is reported");
			assertEq(JSON.stringify((result.details as { cursor?: unknown })
				.cursor), JSON.stringify(first.cursor),
				"the wait keeps the cursor of its own run");
			const text = result.content
				.map((part) => (part as { text?: string }).text ?? "").join("");
			assert(!text.includes("stranger"),
				"the other run's verdict never reaches this wait");
		});
	}
});

test("comms_session_wait: a stale cursor is reported, not attributed", async () => {
	const env = invocation(
		{ status: "cursor-expired", name: "pi-a", nodeId: "node-a",
			cursor: cursorAt(1, 1, 1) }, 2, { STUB_STDERR: "cursor-expired" });
	await withEnv(env, async () => {
		const result = await call("comms_session_wait",
			{ name: "pi-a", cursor: cursorAt(1, 1, 1) });
		assertEq(result.structuredContent.status, "cursor-expired",
			"its own ending, never a settlement");
		assertEq(result.structuredContent.reason, "cursor-expired",
			"named as a stale cursor");
	});
});

test("comms_session_wait: a continuation streams progress before its first answer", async () => {
	const busy = { status: "ok", name: "pi-a", nodeId: "node-a",
		state: "busy", started: true, cursor: cursorAt(1, 5),
		maxWaitMs: 60000 };
	const idle = { status: "ok", name: "pi-a", nodeId: "node-a",
		state: "idle", origin: "settled", started: true, outcome: "settled",
		cursor: cursorAt(1, 6) };
	const env = invocation(undefined, 0, {
		...scripted({ page: busy }, { page: idle }), STUB_DELAY: "0.4" });
	const seen: string[] = [];
	// The line must arrive before anything the daemon answered, which a
	// buffer flushed on the first observation would not do.
	let streamedBeforeAnswer = false;
	const progress = new CommsProgressFeed();
	await withEnv(env, async () => {
		const waited = call("comms_session_wait",
			{ name: "pi-a", cursor: cursorAt(1, 4) },
			{ waitUpdateMs: 20, previewChars: 80,
				subscribeProgress: (listener: unknown) =>
					progress.subscribe(listener as never) },
			{ onUpdate: (update) => {
				const text = update.content[0].text;
				seen.push(text);
				if (update.details.state === undefined &&
						text.includes("the migration checks passed")) {
					streamedBeforeAnswer = true;
				}
			} });
		setTimeout(() => progress.publish({ messageId: "m1",
			from: { agentId: "pi-a", nodeId: "node-a" },
			text: "the migration checks passed" }), 120);
		await waited;
		assert(seen.some((text) =>
			text.includes("the migration checks passed")),
			"the line reached the window");
		assert(streamedBeforeAnswer,
			"it arrived before the first observation answered");
	});
});

test("comms_session_wait: early notices never bypass the node filter", async () => {
	const busy = { status: "ok", name: "pi-a", nodeId: "node-a",
		state: "busy", started: true, cursor: cursorAt(1, 5),
		maxWaitMs: 60000 };
	const idle = { status: "ok", name: "pi-a", nodeId: "node-a",
		state: "idle", origin: "settled", started: true, outcome: "settled",
		cursor: cursorAt(1, 6) };
	const env = invocation(undefined, 0, {
		...scripted({ page: busy }, { page: idle }), STUB_DELAY: "0.3" });
	const seen: string[] = [];
	const progress = new CommsProgressFeed();
	await withEnv(env, async () => {
		const waited = call("comms_session_wait", { name: "pi-a" },
			{ waitUpdateMs: 20, previewChars: 80,
				subscribeProgress: (listener: unknown) =>
					progress.subscribe(listener as never) },
			{ onUpdate: (update) => seen.push(update.content[0].text) });
		setTimeout(() => {
			for (let index = 0; index < 12; index++) {
				progress.publish({ messageId: `m${index}`,
					from: { agentId: "pi-a", nodeId: "node-b" },
					text: `stranger ${index}` });
			}
		}, 100);
		await waited;
		assert(!seen.some((text) => text.includes("stranger")),
			"a line no serving node vouches for is never shown");
	});
});

test("comms_session_wait: zero takes exactly one observation", async () => {
	const busy = { status: "ok", name: "pi-a", nodeId: "node-a",
		state: "busy", started: true, cursor: cursorAt(1, 5),
		maxWaitMs: 60000 };
	const env = invocation(undefined, 0,
		{ ...scripted({ page: busy }), STUB_DELAY: "0.1" });
	await withEnv(env, async () => {
		const result = await call("comms_session_wait",
			{ name: "pi-a", timeoutSeconds: 0 });
		assertEq(recorded(env.STUB_LOG).length, 1, "one request, not a loop");
		assertEq(result.structuredContent.status, "timed-out",
			"a one-shot look is a timeout, never a settlement");
		assertEq(JSON.stringify(result.structuredContent.cursor),
			JSON.stringify(cursorAt(1, 5)), "its cursor continues the wait");
	});
});

test("SessionWaitFeed: started is the observed run's boolean", () => {
	const feed = new SessionWaitFeed("pi-a", () => {}, "pi-a", feedLimits(200));
	assertEq(feed.started, false, "no run observed yet");
	feed.observe({ status: "ok", name: "pi-a", nodeId: "node-a",
		state: "busy", started: true });
	assertEq(feed.started, true, "the observed run has started");
});

test("SessionWaitFeed: the result names the run, not the peer's idleness", () => {
	const feed = new SessionWaitFeed("pi-a", () => {}, "pi-a", feedLimits(200), 0,
		"node-a");
	feed.observe({ status: "ok", name: "pi-a", nodeId: "node-a",
		state: "busy", started: true });
	const settled = feed.result({
		status: "settled", name: "pi-a", started: true, waitedSeconds: 3,
	}, 2000);
	assert(settled.includes("The observed run settled."),
		"the requested run is the subject");
	assert(!settled.includes("peer is idle"),
		"a later busy publication is not reported as idleness");
	const aborted = feed.result({
		status: "aborted", name: "pi-a", started: true, waitedSeconds: 3,
	}, 2000);
	assert(aborted.includes("The observed run was aborted."),
		"an abort is the run's own verdict");
});

test("comms_session_wait: the bound stops where a timer would expire at once", async () => {
	const env = invocation({ status: "ok", name: "pi-a", started: true });
	await withEnv(env, async () => {
		const pis = new FakePi();
		await call("comms_session_wait", { name: "pi-a", timeoutSeconds: 0 }, {},
			{}, pis);
		const bound = pis.tools.get("comms_session_wait")
			.parameters.properties.timeoutSeconds;
		// Node converts a longer delay to about one millisecond, so the schema
		// stops at the largest whole second under its signed 32-bit limit.
		assertEq(bound.maximum, 2147483, "the largest bound a timer holds");
	});
});

test("comms_session_wait: state and progress stream to the window while it holds", async () => {
	const busy = { status: "ok", name: "pi-a", nodeId: "node-a",
		state: "busy", started: true, cursor: cursorAt(1, 5),
		maxWaitMs: 60000 };
	const idle = { status: "ok", name: "pi-a", nodeId: "node-a",
		state: "idle", origin: "settled", started: true, outcome: "settled",
		cursor: cursorAt(1, 6) };
	const env = invocation(undefined, 0, {
		...scripted({ page: busy }, { page: idle }), STUB_DELAY: "0.1" });
	const seen: string[] = [];
	const progress = new CommsProgressFeed();
	await withEnv(env, async () => {
		const waited = call("comms_session_wait", { name: "pi-a" },
			{ waitUpdateMs: 20, previewChars: 80,
				subscribeProgress: (listener: unknown) =>
					progress.subscribe(listener as never) },
			{ onUpdate: (update) => seen.push(update.content[0].text) });
		setTimeout(() => progress.publish({
			messageId: "m1",
			from: { agentId: "pi-a" },
			text: "the focused tests passed",
		}), 60);
		await waited;
		assert(seen.some((text) => text.includes("the focused tests passed")),
			"the progress line reached the window");
		assert(seen.every((text) => text.split("\n").length <= 10),
			"within the collapsed preview");
	});
});

test("comms_session_wait: another peer's progress never reaches the window", async () => {
	const busy = { status: "ok", name: "pi-a", nodeId: "node-a",
		state: "busy", started: true, cursor: cursorAt(1, 5),
		maxWaitMs: 60000 };
	const idle = { status: "ok", name: "pi-a", nodeId: "node-a",
		state: "idle", origin: "settled", started: true, outcome: "settled",
		cursor: cursorAt(1, 6) };
	const env = invocation(undefined, 0, {
		...scripted({ page: busy }, { page: idle }), STUB_DELAY: "0.1" });
	const seen: string[] = [];
	const progress = new CommsProgressFeed();
	await withEnv(env, async () => {
		const waited = call("comms_session_wait", { name: "pi-a" },
			{ waitUpdateMs: 20, previewChars: 80,
				subscribeProgress: (listener: unknown) =>
					progress.subscribe(listener as never) },
			{ onUpdate: (update) => seen.push(update.content[0].text) });
		setTimeout(() => {
			progress.publish({ messageId: "m1",
				from: { agentId: "pi-b" }, text: "not this peer" });
			progress.publish({ messageId: "m2",
				from: { agentId: "pi-a", nodeId: "node-b" },
				text: "another node" });
		}, 60);
		await waited;
		assert(!seen.some((text) => text.includes("not this peer")),
			"another agent's line is dropped");
		assert(!seen.some((text) => text.includes("another node")),
			"another node's line is dropped");
	});
});

test("comms_session_wait: the whole call publishes and restores the waiting state", async () => {
	const states: boolean[] = [];
	const env = invocation(undefined, 0, scripted({ page: {
		status: "ended", name: "pi-a", nodeId: "node-a", state: "idle",
		started: true, reason: "exit", cursor: cursorAt(1, 2) } }));
	await withEnv(env, async () => {
		await call("comms_session_wait", { name: "pi-a" },
			{ setWaitState: (waiting: boolean) => states.push(waiting) });
		assertEq(states.join(","), "true,false",
			"published and restored");
	});
});

test("comms_session_wait: a queued message ends the wait before it runs", async () => {
	const env = invocation({ status: "ok" });
	await withEnv(env, async () => {
		const result = await call("comms_session_wait", { name: "pi-a" },
			{}, { ctx: { hasPendingMessages: () => true } });
		assertEq(result.structuredContent.status, "detached", "detached");
		assertEq(result.structuredContent.reason, "steer",
			"by a queued message");
		assertEq(recorded(env.STUB_LOG).length, 0, "the CLI never ran");
	});
});

test("comms_session_wait: a message queued mid-wait detaches with the cursor so far", async () => {
	const cursor = cursorAt(1, 5);
	const env = invocation(undefined, 0, {
		...scripted({ page: { status: "ok", name: "pi-a", nodeId: "node-a",
			state: "busy", started: true, cursor, maxWaitMs: 60000 } }),
		STUB_DELAY: "1" });
	let queued = false;
	await withEnv(env, async () => {
		const timer = setTimeout(() => { queued = true; }, 150);
		const result = await call("comms_session_wait",
			{ name: "pi-a", cursor }, { waitUpdateMs: 20 },
			{ ctx: { hasPendingMessages: () => queued } });
		clearTimeout(timer);
		assertEq(result.structuredContent.status, "detached", "detached");
		assertEq(result.structuredContent.reason, "steer", "by the message");
		assertEq(JSON.stringify(result.structuredContent.cursor),
			JSON.stringify(cursor), "the cursor so far");
	});
});

test("comms_session_wait: an aborted call never starts its hold", async () => {
	const env = invocation({ status: "ok" });
	const controller = new AbortController();
	controller.abort();
	await withEnv(env, async () => {
		const result = await call("comms_session_wait", { name: "pi-a" },
			{}, { signal: controller.signal });
		assertEq(result.structuredContent.status, "detached", "detached");
		assertEq(result.structuredContent.reason, "abort", "aborted");
		assertEq(recorded(env.STUB_LOG).length, 0, "the CLI never ran");
	});
});

test("comms_session_wait: a refusal is one tool error naming the exit", async () => {
	const env = invocation({ error: "no-session", code: -32602 }, 5,
		{ STUB_STDERR: "pi-comms: no-session [code -32602]\n" });
	await withEnv(env, async () => {
		const result = await call("comms_session_wait", { name: "ghost" });
		assert(result.isError, "a refusal is an error");
		const text = result.content[0].text as string;
		assert(text.includes("exit 5"), "names the exit code");
		assert(text.includes("no-session"), "carries the reason");
	});
});

test("SessionWaitFeed: the streamed snapshot keeps the newest lines", () => {
	const delivered: string[] = [];
	const feed = new SessionWaitFeed("pi-a",
		(text) => delivered.push(text), "pi-a", feedLimits(40),
		performance.now(), "node-a");
	for (let index = 0; index < 60; index++) {
		feed.notice({ messageId: `m${index}`, from: { agentId: "pi-a" },
			text: `line ${index}` });
	}
	feed.publish();
	const snapshot = delivered[delivered.length - 1];
	const lines = snapshot.split("\n");
	assert(lines.length <= 10, "the live preview stays collapsed");
	assert(lines[1].includes("line 51"), "the oldest kept line");
	assert(lines[lines.length - 1].includes("line 59"), "the newest line");
});

test("SessionWaitFeed: one line is clipped, not kept whole", () => {
	const delivered: string[] = [];
	const feed = new SessionWaitFeed("pi-a",
		(text) => delivered.push(text), "pi-a", feedLimits(20), 0);
	feed.observe({ status: "ok", name: "pi-a", nodeId: "node-a",
		state: "busy" });
	feed.notice({ messageId: "m1", from: { agentId: "pi-a" },
		text: "x".repeat(500) });
	feed.publish();
	const body = delivered[delivered.length - 1].split("\n").slice(1);
	assert(body.length === 2, "the state line and the progress line");
	assert(body.every((line) => line.length <= 20),
		"every kept line fits its bound");
	assert(body[1].endsWith("…"), "the clip is marked");
});

test("SessionWaitFeed: the result fits the bound it is given", () => {
	const feed = new SessionWaitFeed("pi-a", () => {}, "pi-a", feedLimits(200), 0,
		"node-a");
	for (let index = 0; index < 20; index++) {
		feed.notice({ messageId: `m${index}`, from: { agentId: "pi-a" },
			text: `line ${index} ${"y".repeat(120)}` });
	}
	for (const max of [0, 40, 200, 1000]) {
		const text = feed.result({
			status: "timed-out", name: "pi-a", started: true, waitedSeconds: 4,
		}, max);
		assert(text.length <= Math.max(max, 200),
			`fits a ${max}-character bound`);
	}
});

test("SessionWaitFeed: a progress line names one peer and one node", () => {
	const feed = new SessionWaitFeed("pi-a", () => {}, "pi-a", feedLimits(80), 0);
	feed.observe({ status: "ok", name: "pi-a", nodeId: "node-a" });
	const line = (agentId: string, nodeId?: string) => ({
		messageId: "m", from: { agentId, nodeId }, text: "x",
	});
	assert(feed.accepts(line("pi-a")), "the peer's own line");
	assert(feed.accepts(line("pi-a", "node-a")), "from the serving node");
	assert(!feed.accepts(line("pi-b")), "another peer's line");
	assert(!feed.accepts(line("pi-a", "node-b")), "another node's line");
});

test("comms_sessions: the argv carries the peer when one is named", async () => {
	const env = invocation({ status: "ok", sessions: [] });
	await withEnv(env, async () => {
		await call("comms_sessions", { node: "rog" });
		assertEq(recorded(env.STUB_LOG)[0].join(" "),
			"--format json --agent pi-test --at=rog session list",
			"the peer comes first");
	});
});

test("CommsArgv: a session wait without options sends only its name", () => {
	assertEq(CommsArgv.sessionWait({ name: "pi-a" }).join(" "),
		"session wait pi-a", "the minimal wait argv");
	assertEq(CommsArgv.reach({ name: "pi-a", node: "rog" }).join(" "),
		"--at=rog session open --name=pi-a", "reach names its peer");
});

test("SessionWaitFeed: same-state activity advances the live feed", () => {
	const delivered: string[] = [];
	const feed = new SessionWaitFeed("pi-a",
		(text) => delivered.push(text), "pi-a", feedLimits(96), 0,
		"node-a");
	feed.observe({ status: "ok", name: "pi-a", nodeId: "node-a",
		state: "busy", started: true, cursor: cursorAt(1, 4) });
	feed.publish();
	feed.observe(activityAt(2, "bash", "npm test"));
	feed.publish();
	const last = delivered[delivered.length - 1];
	assert(last.startsWith("pi-a · busy · bash npm test · "),
		"the header names the running command");
	assert(last.includes("busy · bash npm test"),
		"the history keeps the invocation");
});

test("SessionWaitFeed: a repeated observation does not duplicate activity", () => {
	const delivered: string[] = [];
	const feed = new SessionWaitFeed("pi-a",
		(text) => delivered.push(text), "pi-a", feedLimits(96), 0,
		"node-a");
	const page = activityAt(3, "read", "src/a.ts");
	feed.observe(page);
	feed.observe(page);
	feed.publish();
	const lines = delivered[delivered.length - 1].split("\n").slice(1);
	assertEq(lines.filter((line) => line.includes("read src/a.ts")).length, 1,
		"one line for one invocation");
});

test("SessionWaitFeed: waiting and busy follow the observed state", () => {
	const delivered: string[] = [];
	const feed = new SessionWaitFeed("pi-a",
		(text) => delivered.push(text), "pi-a", feedLimits(96), 0,
		"node-a");
	feed.observe(activityAt(4, "comms_session_wait", "pi-b", 1, 5,
		"waiting"));
	feed.observe(activityAt(4, "comms_session_wait", "pi-b", 1, 6, "busy"));
	feed.publish();
	const body = delivered[delivered.length - 1].split("\n").slice(1);
	assertEq(body[0], "waiting · comms_session_wait pi-b",
		"the blocked call is named");
	assertEq(body[1], "busy · comms_session_wait pi-b",
		"leaving the block is its own line");
});

test("SessionWaitFeed: an activity clear removes the command from the header", () => {
	const delivered: string[] = [];
	const feed = new SessionWaitFeed("pi-a",
		(text) => delivered.push(text), "pi-a", feedLimits(96), 0,
		"node-a");
	feed.observe(activityAt(5, "edit", "src/b.ts", 1, 5));
	feed.observe({ status: "ok", name: "pi-a", nodeId: "node-a",
		state: "busy", started: true, cursor: cursorAt(1, 6) });
	feed.publish();
	const snapshot = delivered[delivered.length - 1];
	assert(!snapshot.split("\n")[0].includes("edit"),
		"the header loses the finished command");
	assert(snapshot.split("\n").includes("busy"),
		"the history says the model is working, not a command");
});

test("SessionWaitFeed: a successor run cannot supply activity", () => {
	const delivered: string[] = [];
	const feed = new SessionWaitFeed("pi-a",
		(text) => delivered.push(text), "pi-a", feedLimits(96), 0,
		"node-a");
	feed.observe(activityAt(6, "bash", "first", 1, 5));
	feed.observe({ status: "ok", name: "pi-a", nodeId: "node-a",
		state: "idle", origin: "settled", outcome: "settled", started: true,
		cursor: cursorAt(1, 6) });
	feed.observe(activityAt(7, "bash", "successor", 2, 7));
	feed.publish();
	const snapshot = delivered[delivered.length - 1];
	assert(!snapshot.includes("successor"),
		"the next run's command is not this run's news");
});

test("SessionWaitFeed: a replacement generation cannot supply activity", () => {
	const delivered: string[] = [];
	const feed = new SessionWaitFeed("pi-a",
		(text) => delivered.push(text), "pi-a", feedLimits(96), 0,
		"node-a", cursorAt(1, 5));
	feed.observe({ status: "ok", name: "pi-a", nodeId: "node-a",
		state: "busy", started: true, generation: "g1",
		cursor: { ...cursorAt(1, 6), generation: "g2" },
		activity: { id: 9, tool: "bash", detail: "stranger", run: 1 } });
	feed.publish();
	assert(!delivered[delivered.length - 1].includes("stranger"),
		"another generation's command is never shown");
});

test("SessionWaitFeed: age ticks do not append duplicate history", () => {
	const delivered: string[] = [];
	const feed = new SessionWaitFeed("pi-a",
		(text) => delivered.push(text), "pi-a", feedLimits(96), 0,
		"node-a");
	const page = activityAt(8, "bash", "make");
	feed.observe(page);
	feed.publish();
	const first = delivered[delivered.length - 1].split("\n").slice(1);
	feed.publish();
	const second = delivered[delivered.length - 1].split("\n").slice(1);
	assertEq(JSON.stringify(second), JSON.stringify(first),
		"an unchanged observation adds no line");
});

test("SessionWaitFeed: a timeout after activity does not claim nothing changed", () => {
	const feed = new SessionWaitFeed("pi-a", () => {}, "pi-a",
		feedLimits(96), 0, "node-a");
	feed.observe(activityAt(10, "bash", "pytest", 1, 5));
	const text = feed.result({
		status: "timed-out", name: "pi-a", state: "busy", started: true,
		waitedSeconds: 30,
	}, 4000);
	assert(text.includes("The wait bound passed. The run is busy."),
		"the bound passed while the run worked");
	assert(!text.includes("nothing changed"),
		"activity changes are never denied");
});

test("SessionWaitFeed: configured window and preview limits are honored", () => {
	const delivered: string[] = [];
	const feed = new SessionWaitFeed("pi-a",
		(text) => delivered.push(text), "pi-a",
		{ lineChars: 24, liveLines: 2, historyLines: 3 }, 0,
		"node-a");
	for (let index = 0; index < 6; index++) {
		feed.notice({ messageId: `m${index}`, from: { agentId: "pi-a" },
			text: `line ${index} ${"z".repeat(60)}` });
	}
	feed.publish();
	const lines = delivered[delivered.length - 1].split("\n");
	assertEq(lines.length, 3, "the tail keeps two lines under its header");
	assert(lines.slice(1).every((line) => line.length <= 24),
		"every line fits the configured width");
});

test("SessionWaitFeed: a page from another node is refused whole", () => {
	const delivered: string[] = [];
	const feed = new SessionWaitFeed("pi-a",
		(text) => delivered.push(text), "pi-a", feedLimits(96), 0, "node-a");
	assertEq(feed.observe(activityAt(1, "read", "first.ts")), true,
		"the first page names the run");
	assertEq(feed.observe({ ...activityAt(2, "bash", "stranger", 1, 6),
		nodeId: "node-b", cursor: { ...cursorAt(1, 6), nodeId: "node-b" } }),
		false, "another node's page is not taken");
	feed.publish();
	assert(!delivered[delivered.length - 1].includes("stranger"),
		"and its command is never shown");
});

test("SessionWaitFeed: a page whose node and cursor disagree is refused", () => {
	const feed = new SessionWaitFeed("pi-a", () => {}, "pi-a",
		feedLimits(96), 0, "node-a");
	assertEq(feed.observe({ ...activityAt(2, "bash", "split", 1, 6),
		nodeId: "node-b", cursor: cursorAt(1, 6) }), false,
		"a first page whose node disagrees with its cursor is another node's");
});

test("SessionWaitFeed: the final text keeps the verdict and the cursor", () => {
	const feed = new SessionWaitFeed("pi-a", () => {}, "pi-a",
		{ lineChars: 200, liveLines: 40, historyLines: 40 }, 0, "node-a");
	for (let index = 0; index < 40; index++) {
		feed.notice({ messageId: `m${index}`, from: { agentId: "pi-a" },
			text: `line ${index} ${"w".repeat(150)}` });
	}
	const cursor = cursorAt(1, 9);
	const text = feed.result({
		status: "settled", name: "pi-a", started: true, waitedSeconds: 3,
		cursor,
	}, 400);
	assert(text.includes("The observed run settled."),
		"the verdict survives a tight bound");
	assert(text.includes(JSON.stringify(cursor)),
		"the cursor a caller continues from survives whole");
});
