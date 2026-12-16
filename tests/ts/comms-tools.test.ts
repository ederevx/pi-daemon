/**
 * pi-daemon — agent-comms tool tests.
 *
 * The tools are a thin argv surface over `pi/bin/pi-comms`, so the tests
 * drive them against a stub CLI script: it records its argv and prints a
 * canned JSON answer with a canned exit code. Each tool gets one success
 * case, and the CLI's failure vocabulary is covered as tool errors.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { test, assert, assertEq, withEnv, scratchDir } from "./harness.ts";
import { ProcessRunner } from "../../pi/extensions/daemon.ts";
import { CommsCli } from "../../pi/extensions/comms/client.ts";
import { CommsArgv } from "../../pi/extensions/comms/protocol.ts";
import {
	COMMS_LOG,
	CommsMessageLog,
} from "../../pi/extensions/comms/message-log.ts";
import { CommsTools } from "../../pi/extensions/comms/tools.ts";
import { execProcess, recorded, stub } from "./comms-stub.ts";

/** The branch a received envelope is appended to, as the session manager
 *  exposes it: the log reads it back on every call, and a navigation is a
 *  different branch holding different entries. */
class FakeSession {
	private current: Array<Record<string, unknown>> = [];

	get entries(): Array<Record<string, unknown>> {
		return this.current;
	}

	getBranch(): Array<Record<string, unknown>> {
		return this.current;
	}

	/** Navigate to a branch that holds nothing this one recorded. */
	switchBranch(): void {
		this.current = [];
	}
}

/** Minimal ExtensionAPI stand-in, as the other extension tests use. */
class FakePi {
	readonly tools = new Map<string, any>();
	readonly session = new FakeSession();
	/** Appends to refuse before the branch takes one, as a full store does. */
	refuseAppends = 0;

	registerTool(definition: any): void {
		this.tools.set(definition.name, definition);
	}

	/** One branch entry of the type the message log owns. */
	appendEntry(customType: string, data: unknown): void {
		if (this.refuseAppends > 0) {
			this.refuseAppends -= 1;
			throw new Error("the branch refused the entry");
		}
		this.session.entries.push({ type: "custom", customType, data });
	}
}

/** Run one tool handler through the stub CLI, against one branch. */
async function call(
	name: string,
	params: Record<string, unknown>,
	pi: FakePi = new FakePi(),
): Promise<any> {
	new CommsTools(
		new CommsCli(new ProcessRunner(execProcess)),
		new CommsMessageLog(pi as never),
	).register(pi as never);
	const tool = pi.tools.get(name);
	return tool.execute("call1", params, undefined, undefined, {
		cwd: scratchDir(),
		sessionManager: pi.session,
	});
}

/** One canned invocation: the stub script, a log, and its answer. */
function invocation(stdout: unknown, exit = 0, stderr = ""): Record<string, string> {
	return {
		PI_COMMS_AGENT_ID: "pi-test",
		PI_COMMS_BIN: stub(),
		STUB_LOG: join(scratchDir(), `stub-${Math.random().toString(16).slice(2)}.log`),
		STUB_STDOUT: stdout === undefined ? "" : JSON.stringify(stdout),
		STUB_STDERR: stderr,
		STUB_EXIT: String(exit),
	};
}

function sameJson(actual: unknown, expected: unknown, message: string): void {
	assertEq(JSON.stringify(actual), JSON.stringify(expected), message);
}

/** The streamed tool-window update. */
type ToolUpdate = (update: {
	content: Array<{ type: "text"; text: string }>;
	details: Record<string, unknown>;
}) => void;

/** Run one tool handler with the tool's own options and a shaped
 *  invocation: the tool's own options are only visible through them. */
async function callWith(
	name: string,
	params: Record<string, unknown>,
	options: Record<string, unknown> = {},
	run: {
		signal?: AbortSignal;
		onUpdate?: ToolUpdate;
		ctx?: Record<string, unknown>;
	} = {},
	pi: FakePi = new FakePi(),
): Promise<any> {
	new CommsTools(
		new CommsCli(new ProcessRunner(execProcess)),
		new CommsMessageLog(pi as never),
		options as never,
	).register(pi as never);
	const tool = pi.tools.get(name);
	return tool.execute("call1", params, run.signal, run.onUpdate, {
		cwd: scratchDir(),
		sessionManager: pi.session,
		...run.ctx,
	});
}

test("comms_send: a string payload uses --text and returns the answer", async () => {
	const env = invocation({ status: "accepted", sequence: 3 });
	await withEnv(env, async () => {
		const result = await call("comms_send", {
			to: "bob", payload: "hello", node: "n2", requestId: "r1",
		});
		assert(!result.isError, "not an error");
		sameJson(result.structuredContent, { status: "accepted", sequence: 3 },
			"structured answer");
		assertEq(
			recorded(env.STUB_LOG)[0].join(" "),
			"--format json --agent pi-test send bob --node=n2 --request-id=r1 --text=hello",
			"argv");
	});
});

test("comms_send: a retried send appends the branch's traffic record once", async () => {
	const env = invocation({ status: "accepted", sequence: 3 });
	await withEnv(env, async () => {
		const pi = new FakePi();
		const ctx = { sessionManager: {
			getEntries: () => pi.session.entries,
			getBranch: () => pi.session.entries,
		} };
		await callWith(
			"comms_send", { to: "bob", payload: "hello", requestId: "r1" },
			{}, { ctx }, pi);
		await callWith(
			"comms_send", { to: "bob", payload: "hello", requestId: "r1" },
			{}, { ctx }, pi);
		const traffic = pi.session.entries.filter((entry) =>
			(entry as Record<string, unknown>).customType === COMMS_LOG);
		assertEq(traffic.length, 1, "the same request id is recorded once");
		assertEq(recorded(env.STUB_LOG).length, 2,
			"and both attempts still reach the service");
	});
});

test("comms_send: a non-string payload travels as positional JSON", async () => {
	const env = invocation({ status: "accepted" });
	await withEnv(env, async () => {
		const result = await call("comms_send", {
			to: "bob", payload: { n: 1 }, requestId: "r2",
		});
		assert(!result.isError, "not an error");
		assertEq(
			recorded(env.STUB_LOG)[0].join(" "),
			'--format json --agent pi-test send bob --request-id=r2 {"n":1}',
			"argv");
	});
});

test("message log: one logger records on each branch that lacks the message, once each", async () => {
	const page = { status: "ok", messages: [{ messageId: "m1" }] };
	const pi = new FakePi();
	const log = new CommsMessageLog(pi as never);
	const ctx = { sessionManager: pi.session } as never;
	// One logger across the whole case: a cache keyed by process would
	// hide what the branch is asked on every call.
	log.record(page, ctx);
	assertEq(pi.session.entries.length, 1, "the first branch records it");
	log.record(page, ctx);
	assertEq(pi.session.entries.length, 1, "the branch that has it records once");
	pi.session.switchBranch();
	log.record(page, ctx);
	assertEq(pi.session.entries.length, 1,
		"another branch is this branch's to record");
});

test("message log: an append the branch refused claims nothing and is retried", async () => {
	const page = { status: "ok", messages: [{ messageId: "m1" }] };
	const pi = new FakePi();
	const log = new CommsMessageLog(pi as never);
	const ctx = { sessionManager: pi.session } as never;
	pi.refuseAppends = 1;
	log.record(page, ctx);
	assertEq(pi.session.entries.length, 0, "nothing was recorded");
	log.record(page, ctx);
	assertEq(pi.session.entries.length, 1, "the same logger retries it");
});

test("comms_ack: positional ids, no mail recorded, and only the ack's own escape declared", async () => {
	const env = invocation({ status: "ok", acknowledged: 2 });
	await withEnv(env, async () => {
		const pi = new FakePi();
		const result = await call("comms_ack", { messageIds: ["m1", "m2"] }, pi);
		assert(!result.isError, "not an error");
		assertEq(recorded(env.STUB_LOG)[0].join(" "),
			"--format json --agent pi-test ack m1 m2", "argv");
		assertEq(pi.session.entries.length, 0, "no mail, no record");

		// The same registration's metadata, read back after it ran.
		const ack = pi.tools.get(CommsTools.ACK);
		assertEq(ack.annotations.readOnlyHint, false,
			"the acknowledgement writes the service, so it is not read-only");
		const declaration = ack.annotations.piGateEscape;
		assertEq(declaration?.version, 1, "the escape declaration is versioned");
		assertEq(JSON.stringify(declaration?.admits), JSON.stringify(["comms_ack"]),
			"every extension publishes only its own tools");
		for (const name of [CommsTools.SEND, CommsTools.SPAWN, CommsTools.PEERS]) {
			assertEq(pi.tools.get(name).annotations.piGateEscape, undefined,
				`${name} declares no escape`);
		}
	});
});

test("comms_spawn: agent id, session name, request id, absolute directory, then argv", async () => {
	const env = invocation({ status: "spawned", requestId: "r3" });
	await withEnv(env, async () => {
		const result = await call("comms_spawn", {
			agentId: "aid", name: "audit", requestId: "r3", dir: "sub",
			argv: ["pi", "--version"],
		});
		assert(!result.isError, "not an error");
		const argv = recorded(env.STUB_LOG)[0];
		assertEq(argv.slice(0, 5).join(" "),
			"--format json --agent pi-test spawn", "prefix");
		assertEq(argv[5], "--agent-id=aid", "agent id");
		assertEq(argv[6], "--name=audit", "session name");
		assertEq(argv[7], "--request-id=r3", "request id");
		assertEq(argv[8], join(scratchDir(), "sub"), "resolved directory");
		assertEq(argv.slice(9).join(" "), "-- pi --version", "argv after --");
		assertEq(result.details.requestId, "r3", "the id is returned");
	});
});

test("comms_spawn: a generated request id is returned so a retry reuses it", async () => {
	const env = invocation({ status: "spawned" });
	await withEnv(env, async () => {
		const result = await call("comms_spawn", {
			agentId: "gen", name: "generated", dir: "sub",
			argv: ["pi", "--version"],
		});
		assert(!result.isError, "not an error");
		const id = result.details.requestId;
		assert(typeof id === "string" && id.length > 0, "an id is returned");
		const argv = recorded(env.STUB_LOG)[0];
		assertEq(argv[5], "--agent-id=gen", "the identity it was given");
		assertEq(argv[6], "--name=generated", "the name it was given");
		assertEq(argv[7], `--request-id=${id}`, "the returned id is the one sent");
	});
});

test("comms_spawn: a launch without an agent id is refused before any CLI runs", async () => {
	const env = invocation({ status: "spawned" });
	await withEnv(env, async () => {
		for (const agentId of [undefined, "", "  "]) {
			const result = await call("comms_spawn", {
				agentId, name: "audit", dir: "sub", task: "audit this",
			});
			assertEq(result.isError, true, `${JSON.stringify(agentId)} is a refusal`);
			assert(result.content[0].text.includes("binds the launched agent"),
				"the refusal says the agent is bound");
		}
		assertEq(recorded(env.STUB_LOG).length, 0, "the CLI never ran");
	});
});

test("comms_spawn: a launch without a session name is refused before any CLI runs", async () => {
	const env = invocation({ status: "spawned" });
	await withEnv(env, async () => {
		for (const name of [undefined, "", "  "]) {
			const result = await call("comms_spawn", {
				agentId: "one", name, dir: "sub", task: "audit this",
			});
			assertEq(result.isError, true, `${JSON.stringify(name)} is a refusal`);
			assert(result.content[0].text.includes("names the session it launches"),
				"the refusal says the launch is named");
		}
		assertEq(recorded(env.STUB_LOG).length, 0, "the CLI never ran");
	});
});

test("comms_spawn: one task is sent as --task before the directory, with no argv", async () => {
	const env = invocation({ status: "spawned" });
	await withEnv(env, async () => {
		const result = await call("comms_spawn", {
			agentId: "one", name: "one", dir: "sub", task: "audit this",
			requestId: "r5",
		});
		assert(!result.isError, "not an error");
		const argv = recorded(env.STUB_LOG)[0];
		assertEq(argv.slice(6).join(" "),
			`--name=one --request-id=r5 --task=audit this ${join(scratchDir(), "sub")}`,
			"the name, the task, then the directory, and no argv");
	});
});

test("comms_spawn: an argv and a task together are refused before any CLI runs", async () => {
	const env = invocation({ status: "spawned" });
	await withEnv(env, async () => {
		for (const params of [
			{ agentId: "one", name: "one", dir: "sub", argv: ["pi"], task: "audit this" },
			{ agentId: "one", name: "one", dir: "sub" },
		]) {
			const result = await call("comms_spawn", params);
			assertEq(result.isError, true, "is an error");
			assert(result.content[0].text.includes("exactly one of argv or task"),
				"the refusal names the choice");
		}
		assertEq(recorded(env.STUB_LOG).length, 0, "the CLI never ran");
	});
});

test("comms_spawn: an empty argv is no command, so a task is still one task", async () => {
	const env = invocation({ status: "spawned" });
	await withEnv(env, async () => {
		const result = await call("comms_spawn", {
			agentId: "one", name: "one", dir: "sub", argv: [], task: "audit this",
			requestId: "r6",
		});
		assert(!result.isError, "not an error");
		const argv = recorded(env.STUB_LOG)[0];
		assertEq(argv.slice(6).join(" "),
			`--name=one --request-id=r6 --task=audit this ${join(scratchDir(), "sub")}`,
			"the task reached the CLI and no empty argv followed it");
	});
});

test("comms_spawn: a launch nobody can confirm still returns the request id", async () => {
	const env = invocation({ status: "unknown" }, 7, "the connection closed");
	await withEnv(env, async () => {
		const result = await call("comms_spawn", {
			agentId: "one", name: "one", dir: "sub", task: "audit this",
		});
		assertEq(result.isError, true, "is an error");
		const id = result.details.requestId;
		assert(typeof id === "string" && id.length > 0,
			"the id is returned so a retry reuses it");
		assertEq(recorded(env.STUB_LOG)[0][7], `--request-id=${id}`,
			"the returned id is the one it sent");
	});
});

test("comms_send: the kind reaches the CLI", async () => {
	const env = invocation({ status: "accepted" });
	await withEnv(env, async () => {
		await call("comms_send", {
			to: "bob", payload: "hi", kind: "report", requestId: "r7",
		});
		assertEq(recorded(env.STUB_LOG)[0].join(" "),
			"--format json --agent pi-test send bob --kind=report " +
			"--request-id=r7 --text=hi", "argv");
	});
});

test("comms_send: a hosted session names itself when no launch identity was set", async () => {
	const env = invocation({ status: "accepted" });
	env.PI_COMMS_AGENT_ID = "";
	env.PI_HOSTED_SESSION = "pi-hosted";
	await withEnv(env, async () => {
		const result = await call("comms_send", { to: "bob", payload: "hi" });
		assert(!result.isError, "not an error");
		const argv = recorded(env.STUB_LOG)[0];
		assertEq(argv.slice(0, 4).join(" "), "--format json --agent pi-hosted",
			"the hosted name is the identity");
	});
});

test("comms_send: the daemon registry names a session that carries no launch id", async () => {
	const state = join(scratchDir(), "state");
	const session = join(scratchDir(), "session.jsonl");
	mkdirSync(join(state, "sessions"), { recursive: true });
	writeFileSync(join(state, "sessions", "sessions.json"), JSON.stringify({
		files: { other: join(scratchDir(), "other.jsonl"), "pi-registered": session },
	}));
	const env = invocation({ status: "accepted" });
	env.PI_COMMS_AGENT_ID = "";
	env.PI_HOSTED_SESSION = "";
	env.PI_DAEMON_STATE_DIR = state;
	env.PI_SESSION_FILE = session;
	await withEnv(env, async () => {
		const result = await call("comms_send", { to: "bob", payload: "hi" });
		assert(!result.isError, "not an error");
		const argv = recorded(env.STUB_LOG)[0];
		assertEq(argv.slice(0, 4).join(" "), "--format json --agent pi-registered",
			"the registry name is the identity");
	});
});

test("comms_send: no launch id and no registry entry leaves the CLI to refuse", async () => {
	const env = invocation(undefined, 1,
		"pi-comms: an agent id is required: --agent or PI_COMMS_AGENT_ID");
	env.PI_COMMS_AGENT_ID = "";
	env.PI_HOSTED_SESSION = "";
	env.PI_DAEMON_STATE_DIR = "";
	env.PI_SESSION_FILE = "";
	await withEnv(env, async () => {
		const result = await call("comms_send", { to: "bob", payload: "hi" });
		assertEq(result.isError, true, "is an error");
		const argv = recorded(env.STUB_LOG)[0];
		assertEq(argv.slice(0, 4).join(" "), "--format json send bob",
			"the command is sent with no identity");
		assert(!argv.includes("--agent"), "no --agent is invented");
	});
});

test("peers: lists the configured peers", async () => {
	const env = invocation({ status: "ok", peers: [] });
	await withEnv(env, async () => {
		const result = await call("peers", {});
		assert(!result.isError, "not an error");
		assertEq(recorded(env.STUB_LOG)[0].join(" "),
			"--format json --agent pi-test peer list", "argv");
	});
});

test("failure: a declined send (exit 2) carries stderr and the answer", async () => {
	const answer = { status: "undeliverable", reason: "no-such-peer" };
	const env = invocation(answer, 2, "pi-comms: declined: no-such-peer");
	await withEnv(env, async () => {
		const result = await call("comms_send", {
			to: "bob", payload: "hi", requestId: "r4",
		});
		assertEq(result.isError, true, "is an error");
		assertEq(result.details.exitCode, 2, "exit code kept");
		assert(result.details.stderr.includes("declined"), "stderr kept");
		sameJson(result.details.answer, answer, "answer kept");
		assert(result.content[0].text.includes("exit 2"), "text names the exit");
	});
});

test("failure: no service (exit 4) is a tool error", async () => {
	const env = invocation(undefined, 4, "pi-comms: no service: no live entry");
	await withEnv(env, async () => {
		const result = await call("peers", {});
		assertEq(result.isError, true, "is an error");
		assertEq(result.details.exitCode, 4, "exit code kept");
		assert(result.content[0].text.includes("exit 4"), "text names the exit");
		assert(result.content[0].text.includes("no service"), "text names the code");
	});
});

test("failure: a usage error (exit 1) is a tool error", async () => {
	const env = invocation(undefined, 1,
		"pi-comms: an agent id is required: --agent or PI_COMMS_AGENT_ID");
	await withEnv(env, async () => {
		const result = await call("comms_send", {
			to: "bob", payload: "hi", requestId: "r11",
		});
		assertEq(result.isError, true, "is an error");
		assertEq(result.details.exitCode, 1, "exit code kept");
		assert(result.content[0].text.includes("agent id is required"),
			"stderr carried");
	});
});

test("failure: a missing binary is a tool error, not a throw", async () => {
	await withEnv({
		PI_COMMS_BIN: join(scratchDir(), "absent-pi-comms"),
	}, async () => {
		const result = await call("peers", {});
		assertEq(result.isError, true, "is an error");
		assert(result.content[0].text.includes("not found"), "text names the path");
	});
});

test("argv: send omits absent options and keeps a string payload plain", () => {
	assertEq(CommsArgv.send({ to: "bob", payload: "hi", requestId: "r" }).join(" "),
		"send bob --request-id=r --text=hi", "minimal send argv");
});

test("argv: --at precedes the command, so the whole one runs there", () => {
	assertEq(CommsArgv.ack({ node: "peer", messageIds: ["m1"] }).join(" "),
		"--at=peer ack m1", "an ack runs there");
	assertEq(CommsArgv.spawn({
		agentId: "one", name: "n", node: "peer", dir: "/srv", task: "t",
	}).join(" "),
		"--at=peer spawn --agent-id=one --name=n --task=t /srv", "a launch runs there");
});

test("argv: send keeps its recipient node separate from where it runs", () => {
	assertEq(CommsArgv.send({
		to: "bob", node: "other", at: "peer", payload: "hi", requestId: "r",
	}).join(" "),
		"--at=peer send bob --node=other --request-id=r --text=hi",
		"the recipient's node and the node it runs at are different questions");
});

test("comms_spawn: a remote launch takes the directory verbatim", async () => {
	const env = invocation({ status: "spawned", requestId: "r4" });
	await withEnv(env, async () => {
		const result = await call("comms_spawn", {
			agentId: "one", name: "one", requestId: "r4", dir: "/srv/work",
			task: "do it", node: "peer",
		});
		assert(!result.isError, "not an error");
		const argv = recorded(env.STUB_LOG)[0];
		assertEq(argv.slice(0, 6).join(" "),
			"--format json --agent pi-test --at=peer spawn", "prefix");
		assertEq(argv[6], "--agent-id=one", "agent id");
		assertEq(argv[7], "--name=one", "session name");
		assertEq(argv[8], "--request-id=r4", "request id");
		assertEq(argv[10], "/srv/work",
			"the destination's own path, not one resolved here");
	});
});

test("peers: a node lists the peers that node reaches", async () => {
	const env = invocation({ status: "ok", peers: [] });
	await withEnv(env, async () => {
		const result = await call("peers", { node: "peer" });
		assert(!result.isError, "not an error");
		assertEq(recorded(env.STUB_LOG)[0].join(" "),
			"--format json --agent pi-test --at=peer peer list", "argv");
	});
});

test("peers: an oversized answer ends with the mail truncation notice", async () => {
	const answer = { status: "ok", payload: "x".repeat(60001) };
	const env = invocation(answer);
	await withEnv(env, async () => {
		const result = await call("peers", {});
		const text = result.content[0].text as string;
		assert(text.endsWith(
			`\n… truncated (${JSON.stringify(answer).length} chars)`),
			"the notice names the full JSON length");
	});
});

test("comms_send: an accepted send records the session's own mail on the branch", async () => {
	const env = invocation({ status: "accepted", sequence: 2 });
	await withEnv(env, async () => {
		const pi = new FakePi();
		await callWith("comms_send", {
			to: "bob", payload: "hi", requestId: "r8",
		}, {}, {}, pi);
		assertEq(pi.session.entries.length, 1, "one entry");
		const entry = pi.session.entries[0];
		assertEq(entry.customType, COMMS_LOG, "the log's own type");
		sameJson(entry.data, {
			direction: "sent",
			to: { agentId: "bob", nodeId: "" },
			kind: "text",
			requestId: "r8",
			status: "accepted",
			payload: "hi",
			preview: "hi",
		}, "the send is recorded whole");
	});
});

test("comms_send: a queued send records too, and a failed send records nothing", async () => {
	const queued = invocation({ status: "queued" });
	await withEnv(queued, async () => {
		const pi = new FakePi();
		await callWith("comms_send", {
			to: "bob", payload: "hi", requestId: "r9",
		}, {}, {}, pi);
		assertEq(pi.session.entries.length, 1, "a queued send is mail too");
	});
	const declined = invocation({ status: "undeliverable" }, 2,
		"pi-comms: declined: no-such-peer");
	await withEnv(declined, async () => {
		const pi = new FakePi();
		const result = await callWith("comms_send", {
			to: "bob", payload: "hi", requestId: "r10",
		}, {}, {}, pi);
		assertEq(result.isError, true, "is an error");
		assertEq(pi.session.entries.length, 0, "a failed send records nothing");
	});
});
