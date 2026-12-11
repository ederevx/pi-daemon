/**
 * pi-daemon — the tool-completion contract tests.
 *
 * A deferred tool result must say so, a caller must be able to learn which
 * registered tool resolves it, and the resolver must return the operation's
 * real output and status. These tests own each piece in isolation: the
 * metadata, the per-call scope, the pi-rpc/1 provider, and the resolver.
 */

import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	createEventBus,
} from "@earendil-works/pi-coding-agent";

import { ToolCompletionCalls } from "../../pi/extensions/completion/calls.ts";
import {
	COMPLETION_DESCRIBE,
	COMPLETION_SERVICE,
	COMPLETION_VERSION,
	CompletionMetadata,
	type CompletionBinding,
} from "../../pi/extensions/completion/protocol.ts";
import { ToolCompletionService } from "../../pi/extensions/completion/service.ts";
import { ToolCompletionTool } from "../../pi/extensions/completion/tool.ts";
import type { Ticket } from "../../pi/extensions/offload/ticket-record.ts";
import { test, assert, assertEq } from "./harness.ts";

/** A ticket record as the daemon returns it. */
function ticket(
	status: Ticket["status"],
	exit: number | null = status === "running" ? null : 0,
	error: string | null = null,
): Ticket {
	return {
		id: "t-1",
		session: "abc",
		cwd: "/x",
		command: "printf out",
		kind: "shell" as const,
		status,
		created: 1,
		started: 1,
		finished: status === "running" ? null : 2,
		exit,
		term: null,
		truncated: false,
		error,
	};
}

interface TicketCall {
	op: "wait" | "outputAll";
	id: string;
	timeout?: number;
	signal?: AbortSignal;
}

/** A ticket client that reports the given statuses in order, last sticking. */
class ScriptedClient {
	readonly waits: string[] = [];
	readonly outputReads: string[] = [];
	readonly calls: TicketCall[] = [];
	constructor(
		private readonly statuses: Ticket["status"][],
		private readonly output: string,
		private readonly exit: number | null = 0,
		private readonly error: string | null = null,
	) {}

	async wait(
		id: string,
		timeoutSeconds: number,
		signal?: AbortSignal,
	): Promise<Ticket> {
		this.waits.push(id);
		this.calls.push({ op: "wait", id, timeout: timeoutSeconds, signal });
		const step = this.statuses.length > 1
			? this.statuses.shift()! : this.statuses[0];
		return { ...ticket(step, step === "running" ? null : this.exit, this.error), id };
	}

	async outputAll(id: string, signal?: AbortSignal): Promise<string> {
		this.outputReads.push(id);
		this.calls.push({ op: "outputAll", id, signal });
		return this.output;
	}
}

test("completion: metadata is additive, versioned, and read back defensively", () => {
	const pending = CompletionMetadata.pending({ ticket: "t-9" });
	assertEq(pending.state, "pending");
	assertEq(pending.version, COMPLETION_VERSION);
	assertEq((pending as { service: string }).service, COMPLETION_SERVICE);

	const attached = CompletionMetadata.attach({ truncated: false }, pending);
	assertEq(attached.truncated, false, "the tool's own details are preserved");
	assertEq(CompletionMetadata.of(attached)?.state, "pending");

	const final = CompletionMetadata.of(CompletionMetadata.attach(undefined, CompletionMetadata.final()));
	assertEq(final?.state, "final");
	assertEq(CompletionMetadata.of({}), undefined, "an unmarked result reads as unadvertised");
	assertEq(CompletionMetadata.of({ toolCompletion: { version: 1, state: "pending" } }), undefined,
		"a pending mark without a payload is malformed");
	assertEq(CompletionMetadata.of({ toolCompletion: { state: "final" } }), undefined,
		"a mark without a version is malformed");
});

test("completion: each call's mark stays in its own scope", async () => {
	const calls = new ToolCompletionCalls();
	const tool = {
		async execute(input: string): Promise<{ details?: unknown; content: Array<{ type: string; text: string }> }> {
			if (input === "defer") calls.pending({ ticket: input });
			await new Promise((resolve) => setTimeout(resolve, input === "defer" ? 5 : 1));
			return { content: [{ type: "text", text: input }], details: { seen: input } };
		},
	};
	calls.attach(tool);
	const [deferred, local] = await Promise.all([
		tool.execute("defer"),
		tool.execute("local"),
	]);
	assertEq(CompletionMetadata.of(deferred.details)?.state, "pending");
	assertEq((CompletionMetadata.of(deferred.details) as { payload: { ticket: string } }).payload.ticket, "defer");
	assertEq(CompletionMetadata.of(local.details)?.state, "final", "a concurrent local call is never marked");
	assertEq((local.details as { seen: string }).seen, "local", "the tool's own details survive");
});

test("completion: the service answers hello and describe before any await", () => {
	const bus = createEventBus();
	const bindings: CompletionBinding[] = [
		{ tool: "bash", versions: [COMPLETION_VERSION], resolver: { name: ToolCompletionTool.NAME } },
	];
	const stop = new ToolCompletionService(bus, bindings).start();
	const replies: Array<{ id: string; result?: unknown; error?: { code: number; message: string } }> = [];
	const off = bus.on("pi-rpc/tool-completion/reply", (data) => {
		replies.push(data as { id: string; result?: unknown });
	});

	bus.emit("pi-rpc/tool-completion", { jsonrpc: "2.0", id: "a", method: "rpc.hello" });
	assertEq(replies.length, 1, "hello is answered synchronously");
	const hello = replies[0].result as { service: string; version: number; methods: string[] };
	assertEq(hello.service, COMPLETION_SERVICE);
	assertEq(hello.version, COMPLETION_VERSION);
	assert(hello.methods.includes(COMPLETION_DESCRIBE), "hello advertises describe");

	bus.emit("pi-rpc/tool-completion", {
		jsonrpc: "2.0", id: "b", method: "completion.describe",
	});
	const described = replies[1].result as { bindings: CompletionBinding[] };
	assertEq(described.bindings.length, 1);
	assertEq(described.bindings[0].tool, "bash");
	assertEq(described.bindings[0].resolver.name, ToolCompletionTool.NAME);

	bus.emit("pi-rpc/tool-completion", { jsonrpc: "2.0", id: "c", method: "nope" });
	assertEq(replies[2].error?.code, -32601, "an unknown method is a JSON-RPC error");

	stop();
	bus.emit("pi-rpc/tool-completion", { jsonrpc: "2.0", id: "d", method: "rpc.hello" });
	assertEq(replies.length, 3, "the unsubscribe stops serving");
	off();
});

test("completion: the resolver waits for the ticket and returns its real output", async () => {
	const client = new ScriptedClient(["running", "done"], "bridge-final-output\n");
	const signal = new AbortController().signal;
	const tool = new ToolCompletionTool({ client }, 7);
	const result = await tool.execute({ version: 1, payload: { ticket: "t-1" } }, signal);
	assertEq(result.content[0].text, "bridge-final-output\n");
	assertEq(result.details.ticket.id, "t-1");
	assertEq(result.details.ticket.status, "done");
	assertEq(JSON.stringify(result.details.toolCompletion),
		'{"version":1,"state":"final"}');
	assert("isError" in result, "the success result keeps the optional field");
	assertEq(result.isError, undefined, "a clean exit is not an error");
	assertEq(client.calls.length, 3);
	assertEq(client.calls[0].op, "wait");
	assertEq(client.calls[0].id, "t-1");
	assertEq(client.calls[0].timeout, 7);
	assertEq(client.calls[0].signal, signal);
	assertEq(client.calls[1].op, "wait");
	assertEq(client.calls[1].timeout, 7);
	assertEq(client.calls[1].signal, signal);
	assertEq(client.calls[2].op, "outputAll");
	assertEq(client.calls[2].id, "t-1");
	assertEq(client.calls[2].signal, signal);
});

test("completion: a failed command keeps its output and reports the failure", async () => {
	const failed = await new ToolCompletionTool(
		{ client: new ScriptedClient(["failed"], "boom-out\n", 3, "signal 9") }, 1)
		.execute({ version: 1, payload: { ticket: "t-1" } });
	assertEq(failed.content[0].text, "boom-out\n\n[failed exit 3 signal 9]");
	assertEq(failed.isError, true);

	const nonzero = await new ToolCompletionTool(
		{ client: new ScriptedClient(["done"], "boom-out\n", 3, "signal 9") }, 1)
		.execute({ version: 1, payload: { ticket: "t-1" } });
	assertEq(nonzero.content[0].text, "boom-out\n\n[done exit 3 signal 9]");
	assertEq(nonzero.isError, true);

	const cancelled = await new ToolCompletionTool(
		{ client: new ScriptedClient(["cancelled"], "boom-out\n", null) }, 1)
		.execute({ version: 1, payload: { ticket: "t-1" } });
	assertEq(cancelled.content[0].text, "boom-out\n\n[cancelled]");
	assertEq(cancelled.isError, true);
});

test("completion: unsupported versions and malformed payloads fail loudly", async () => {
	const client = new ScriptedClient(["done"], "");
	const tool = new ToolCompletionTool({ client }, 1);
	const refusal = async (
		version: number,
		payload: unknown,
	): Promise<string> => {
		try {
			await tool.execute({ version, payload });
			return "";
		} catch (error) {
			return (error as Error).message;
		}
	};
	const versionMessage = "tool_completion: unsupported completion version 2; " +
		"this resolver speaks 1.";
	const payloadMessage =
		"tool_completion: the payload names no operation to resolve.";
	assertEq(await refusal(2, { ticket: "t-1" }), versionMessage);
	assertEq(await refusal(2, {}), versionMessage, "version rejection wins");
	for (const payload of [null, {}, { ticket: 1 }, { ticket: "" }]) {
		assertEq(await refusal(1, payload), payloadMessage);
	}
	assertEq(client.calls.length, 0, "refusals never touch the client");
});

test("completion: the resolver registers as a codemode tool, never model-facing", () => {
	const registered: Array<{ name: string; exposure?: string; execute?: unknown }> = [];
	const pi = {
		registerTool: (tool: { name: string; exposure?: string; execute?: unknown }) => registered.push(tool),
	};
	new ToolCompletionTool({ client: new ScriptedClient(["done"], "") }, 1).register(pi as never);
	assertEq(registered.length, 1);
	assertEq(registered[0].name, ToolCompletionTool.NAME);
	assertEq(registered[0].exposure, "codemode");
	assert(typeof registered[0].execute === "function");
});

test("completion: the resolver card and schema are pinned", async () => {
	const registered: Array<Record<string, unknown>> = [];
	const pi = { registerTool: (tool: Record<string, unknown>) => registered.push(tool) };
	const client = new ScriptedClient(
		["running", "done"], "bridge-final-output\n");
	new ToolCompletionTool({ client }, 7).register(pi as never);
	assertEq(registered.length, 1);
	const card = registered[0];
	assertEq(card.name, "tool_completion");
	assertEq(card.label, "tool completion");
	assertEq(card.description,
		"Resolve a tool result that was an acknowledgment: waits for the " +
		"daemon-owned operation the producer started and returns its real " +
		"output and status. Called by tools that resolve deferred results; " +
		"it is not a model-facing tool.");
	assertEq(JSON.stringify(card.parameters),
		'{"type":"object","required":["version","payload"],"properties":' +
		'{"version":{"type":"number","description":"Completion schema version ' +
		'the caller understands"},"payload":{"description":"The producer\'s ' +
		'opaque pending-completion payload"}}}');
	assertEq(card.exposure, "codemode");
	assertEq(JSON.stringify(card.annotations),
		'{"readOnlyHint":true,"openWorldHint":false}');
	const execute = card.execute as (
		id: string,
		params: { version: number; payload: unknown },
		signal?: AbortSignal,
	) => Promise<{ content: Array<{ text: string }> }>;
	const signal = new AbortController().signal;
	const result = await execute(
		"call-1", { version: 1, payload: { ticket: "t-1" } }, signal);
	assertEq(result.content[0].text, "bridge-final-output\n");
	assertEq(client.calls.length, 3);
	assertEq(client.calls[0].op, "wait");
	assertEq(client.calls[0].timeout, 7);
	assertEq(client.calls[0].signal, signal);
	assertEq(client.calls[1].op, "wait");
	assertEq(client.calls[2].op, "outputAll");
	assertEq(client.calls[2].signal, signal);
});

test("completion: resolver bytes, empty output, and failure notes are pinned", async () => {
	const clean = await new ToolCompletionTool(
		{ client: new ScriptedClient(["done"], "") }, 1)
		.execute({ version: 1, payload: { ticket: "t-1" } });
	assertEq(clean.content[0].text, "(no output)");
	assertEq(clean.details.ticket.id, "t-1");
	assertEq(JSON.stringify(clean.details.toolCompletion),
		'{"version":1,"state":"final"}');
	assert("isError" in clean);
	assertEq(clean.isError, undefined);

	const failed = await new ToolCompletionTool(
		{ client: new ScriptedClient(["failed"], "", 3, "signal 9") }, 1)
		.execute({ version: 1, payload: { ticket: "t-1" } });
	assertEq(failed.content[0].text, "(no output)\n[failed exit 3 signal 9]");
	assertEq(failed.isError, true);
});

test("completion: truncation keeps the tail and its exact footer", async () => {
	const lines = Array(DEFAULT_MAX_LINES + 1).fill("x").join("\n");
	const result = await new ToolCompletionTool(
		{ client: new ScriptedClient(["done"], lines) }, 1)
		.execute({ version: 1, payload: { ticket: "t-1" } });
	const footer = `\n[Output truncated: ${DEFAULT_MAX_LINES} of ` +
		`${DEFAULT_MAX_LINES + 1} lines kept]`;
	const expected = Array(DEFAULT_MAX_LINES).fill("x").join("\n") + footer;
	assertEq(result.content[0].text, expected);

	const longLine = "x".repeat(DEFAULT_MAX_BYTES + 1);
	const single = await new ToolCompletionTool(
		{ client: new ScriptedClient(["done"], longLine) }, 1)
		.execute({ version: 1, payload: { ticket: "t-1" } });
	assertEq(single.content[0].text, "x".repeat(DEFAULT_MAX_BYTES) +
		"\n[Output truncated: 1 of 1 lines kept]");

	const truncatedFailure = await new ToolCompletionTool(
		{ client: new ScriptedClient(["failed"], lines, 3, "signal 9") }, 1)
		.execute({ version: 1, payload: { ticket: "t-1" } });
	assertEq(truncatedFailure.content[0].text,
		expected + "\n[failed exit 3 signal 9]");
});

test("completion: cancellation stops before any output read", async () => {
	const controller = new AbortController();
	const reason = new Error("stop");
	const client = {
		waits: 0,
		outputReads: 0,
		async wait(): Promise<Ticket> {
			this.waits += 1;
			controller.abort(reason);
			return ticket("running");
		},
		async outputAll(): Promise<string> {
			this.outputReads += 1;
			return "never";
		},
	};
	const tool = new ToolCompletionTool({ client }, 1);
	let caught: unknown;
	try {
		await tool.execute(
			{ version: 1, payload: { ticket: "t-1" } }, controller.signal);
	} catch (error) {
		caught = error;
	}
	assertEq(caught, reason);
	assertEq(client.waits, 1);
	assertEq(client.outputReads, 0);
});

test("completion: RPC envelopes and unknown methods are pinned", () => {
	const bus = createEventBus();
	const bindings: CompletionBinding[] = [
		{ tool: "bash", versions: [1], resolver: { name: "tool_completion" } },
	];
	const stop = new ToolCompletionService(bus, bindings).start();
	const replies: unknown[] = [];
	const off = bus.on("pi-rpc/tool-completion/reply", (data) => replies.push(data));
	bus.emit("pi-rpc/tool-completion", {
		jsonrpc: "2.0", id: "a", method: "rpc.hello",
	});
	bus.emit("pi-rpc/tool-completion", {
		jsonrpc: "2.0", id: "b", method: "completion.describe",
	});
	bus.emit("pi-rpc/tool-completion", {
		jsonrpc: "2.0", id: "c", method: "nope",
	});
	assertEq(JSON.stringify(replies), JSON.stringify([
		{ jsonrpc: "2.0", id: "a", result: {
			service: "tool-completion", version: 1,
			methods: ["rpc.hello", "completion.describe"], topics: [],
		} },
		{ jsonrpc: "2.0", id: "b", result: { bindings } },
		{ jsonrpc: "2.0", id: "c", error: {
			code: -32601, message: "method not found",
		} },
	]));
	bus.emit("pi-rpc/tool-completion", { id: "d", method: "rpc.hello" });
	bus.emit("pi-rpc/tool-completion", {
		jsonrpc: "1.0", id: "e", method: "rpc.hello",
	});
	bus.emit("pi-rpc/tool-completion", {
		jsonrpc: "2.0", id: 1, method: "rpc.hello",
	});
	bus.emit("pi-rpc/tool-completion", {
		jsonrpc: "2.0", id: "f", method: 1,
	});
	assertEq(replies.length, 3, "malformed envelopes are ignored");
	stop();
	bus.emit("pi-rpc/tool-completion", {
		jsonrpc: "2.0", id: "g", method: "rpc.hello",
	});
	assertEq(replies.length, 3, "the unsubscribe stops serving");
	off();
});
