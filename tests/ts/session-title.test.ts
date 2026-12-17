/**
 * pi-daemon — session-title gate and `session_name`.
 *
 * A hosted session that no user prompt started would list in pi's /resume as
 * "(no messages)". It gets a provisional name and every other tool is
 * blocked until the agent supplies a short title through `session_name`.
 */

import { assert, assertEq, test, withEnv } from "./harness.ts";
import { SessionTitle } from "../../pi/extensions/daemon/session-title.ts";

type Handler = (event: any, ctx: any) => any;

class MockPi {
	readonly tools = new Map<string, any>();
	readonly handlers = new Map<string, Handler[]>();
	active?: string[];
	private name?: string;

	on(name: string, handler: Handler): void {
		const list = this.handlers.get(name) ?? [];
		list.push(handler);
		this.handlers.set(name, list);
	}

	registerTool(def: any): void {
		this.tools.set(def.name, def);
	}

	getAllTools(): Array<{ name: string; annotations?: Record<string, unknown> }> {
		return [...this.tools.values()].map((tool) => ({
			name: tool.name,
			...(tool.annotations ? { annotations: tool.annotations } : {}),
		}));
	}

	getActiveTools(): string[] {
		return this.active ?? [...this.tools.keys()];
	}

	getSessionName(): string | undefined {
		return this.name;
	}

	setSessionName(name: string): void {
		this.name = name.replace(/\s+/g, " ").trim() || undefined;
	}

	listener(event: string): Handler {
		return this.handlers.get(event)![0];
	}

	async toolCall(toolName: string, ctx: any): Promise<any> {
		let answer: any;
		for (const handler of this.handlers.get("tool_call") ?? []) {
			const result = await handler({ toolName, input: {} }, ctx);
			if (result?.block) return result;
			if (result !== undefined) answer = result;
		}
		return answer;
	}
}

function mount(): { pi: MockPi; tool: any } {
	const pi = new MockPi();
	new SessionTitle(pi as never).register();
	return { pi, tool: pi.tools.get("session_name") };
}

function sessionCtx(
	entries: unknown[] = [],
	file: string | null = "/x/conv.jsonl",
): any {
	return {
		sessionManager: {
			getSessionFile: () => file,
			getEntries: () => entries,
		},
	};
}

const USER_TEXT = [{
	type: "message",
	message: { role: "user", content: "do the work" },
}];

test("session-title: a custom run holds a provisional name and asks for one", async () => {
	await withEnv({ PI_HOSTED_SESSION: "pi-test" }, async () => {
		const { pi } = mount();
		const result = await pi.listener("before_agent_start")({
			messageType: "custom",
			message: { customType: "pi-agent-comms" },
		}, sessionCtx());
		assertEq(pi.getSessionName(), "pi-test (unnamed)",
			"the provisional name keeps /resume out of (no messages)");
		assertEq(result?.message?.customType, "daemon-session-name",
			"the run is told to name itself");
		assert(String(result?.message?.content).includes("session_name"),
			"the instruction names the tool");
	});
});

test("session-title: a reap offer already asks for the name", async () => {
	await withEnv({ PI_HOSTED_SESSION: "pi-test" }, async () => {
		const { pi } = mount();
		const result = await pi.listener("before_agent_start")({
			messageType: "custom",
			message: { customType: "daemon-gc-reap" },
		}, sessionCtx());
		assertEq(pi.getSessionName(), "pi-test (unnamed)",
			"the reap-woken run still gets a provisional name");
		assertEq(result, undefined, "the offer asks in its own tool call");
	});
});

test("session-title: the gate blocks every tool until the session is named", async () => {
	await withEnv({ PI_HOSTED_SESSION: "pi-test" }, async () => {
		const { pi } = mount();
		const ctx = sessionCtx();
		for (const tool of ["bash", "read", "comms_ack", "pre_daemon"]) {
			const result = await pi.toolCall(tool, ctx);
			assertEq(result?.block, true, `${tool} is blocked`);
			assert(String(result?.reason).includes("session_name"),
				`${tool} names the way in`);
		}
		for (const tool of ["session_name", "daemon_gc_reap"]) {
			assertEq(await pi.toolCall(tool, ctx), undefined,
				`${tool} is admitted`);
		}
	});
});

test("session-title: a valid name opens the gate", async () => {
	await withEnv({ PI_HOSTED_SESSION: "pi-test" }, async () => {
		const { pi, tool } = mount();
		const ctx = sessionCtx();
		const result = await tool.execute("call-1",
			{ name: "Review gate fix" }, undefined, undefined, ctx);
		assertEq(result.isError, undefined, "the title is accepted");
		assertEq(pi.getSessionName(), "Review gate fix",
			"the session carries the title");
		assert(String(result.content[0].text).includes("Review gate fix"),
			"the reply echoes the title");
		assertEq(await pi.toolCall("bash", ctx), undefined,
			"the gate is open");
	});
});

test("session-title: unusable names are refused and keep the gate closed", async () => {
	await withEnv({ PI_HOSTED_SESSION: "pi-test" }, async () => {
		for (const name of [
			"", "   ", "(no messages)", "pi-test", "test",
			"my session (unnamed)",
		]) {
			const { pi, tool } = mount();
			const result = await tool.execute("call-1", { name },
				undefined, undefined, sessionCtx());
			assertEq(result.isError, true, `${JSON.stringify(name)} is refused`);
			assertEq(pi.getSessionName(), undefined,
				`${JSON.stringify(name)} leaves the session unnamed`);
			assertEq((await pi.toolCall("bash", sessionCtx()))?.block, true,
				"the gate remains closed");
		}
	});
});

test("session-title: whitespace collapses and the title is bounded", async () => {
	await withEnv({ PI_HOSTED_SESSION: "pi-test" }, async () => {
		const { pi: pi1, tool: t1 } = mount();
		const first = await t1.execute("call-1", { name: "Line one\nLine two" },
			undefined, undefined, sessionCtx());
		assertEq(first.isError, undefined, "multi-line title accepted");
		assertEq(pi1.getSessionName(), "Line one Line two", "whitespace collapsed");
		const { pi: pi2, tool: t2 } = mount();
		const second = await t2.execute("call-1", { name: "a".repeat(100) },
			undefined, undefined, sessionCtx());
		assertEq(second.isError, undefined, "long title accepted");
		assertEq(pi2.getSessionName()?.length, 80, "title is cut to 80 characters");
	});
});

test("session-title: sessions with a title, prompt, or unreadable state do not owe", async () => {
	await withEnv({ PI_HOSTED_SESSION: "pi-test" }, async () => {
		const named = mount();
		named.pi.setSessionName("Existing title");
		assertEq(await named.pi.toolCall("bash", sessionCtx()), undefined,
			"a real name does not owe");
		const prompted = mount();
		assertEq(await prompted.pi.toolCall("bash", sessionCtx(USER_TEXT)), undefined,
			"existing user text does not owe");
		const noFile = mount();
		assertEq(await noFile.pi.toolCall("bash", sessionCtx([], null)), undefined,
			"no session file does not owe");
		const unreadable = mount();
		assertEq(await unreadable.pi.toolCall("bash", {
			sessionManager: {
				getSessionFile: () => "/x/conv.jsonl",
				getEntries: () => { throw new Error("torn"); },
			},
		}), undefined, "unreadable entries fail open");
	});
	await withEnv({ PI_HOSTED_SESSION: undefined }, async () => {
		const unhosted = mount();
		assertEq(await unhosted.pi.toolCall("bash", sessionCtx()), undefined,
			"an unhosted session does not owe");
	});
	await withEnv({ PI_HOSTED_SESSION: "pi-test" }, async () => {
		const imageOnly = mount();
		const imageEntries = [{
			type: "message",
			message: { role: "user", content: [{ type: "image" }] },
		}];
		assertEq((await imageOnly.pi.toolCall("bash", sessionCtx(imageEntries)))?.block,
			true, "an image-only prompt still owes a name");
	});
});

test("session-title: a user prompt clears a provisional name but never a real one", async () => {
	await withEnv({ PI_HOSTED_SESSION: "pi-test" }, async () => {
		const provisional = mount();
		const before = provisional.pi.listener("before_agent_start");
		await before({ messageType: "custom",
			message: { customType: "pi-agent-comms" } }, sessionCtx());
		assertEq(provisional.pi.getSessionName(), "pi-test (unnamed)",
			"held while unnamed");
		await before({ messageType: "user", prompt: "do the work" },
			sessionCtx(USER_TEXT));
		assertEq(provisional.pi.getSessionName(), undefined,
			"the user prompt becomes the title instead");
		const named = mount();
		named.pi.setSessionName("Real title");
		await named.pi.listener("before_agent_start")(
			{ messageType: "user", prompt: "do the work" }, sessionCtx(USER_TEXT));
		assertEq(named.pi.getSessionName(), "Real title",
			"a real name is never cleared");
	});
});

test("session-title: the gate admits everything while its way in is not offered", async () => {
	await withEnv({ PI_HOSTED_SESSION: "pi-test" }, async () => {
		const { pi } = mount();
		pi.active = [];
		assertEq(await pi.toolCall("bash", sessionCtx()), undefined,
			"an undeclared way in cannot deadlock the session");
	});
});
