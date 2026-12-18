/**
 * pi-daemon — comms wait guard tests.
 * Waiting on agent-comms belongs to comms_session_wait alone: the guard
 * must refuse `pi-comms wait` and `pi-comms session wait` in bash,
 * powershell, and daemon_tasks submit, while other comms verbs and
 * unrelated words stay allowed.
 */

import { test, assert, assertEq } from "./harness.ts";
import { CommsArgv } from "../../pi/extensions/comms/argv.ts";
import {
	CommsWaitGuard,
} from "../../pi/extensions/comms/wait-guard.ts";

type Handler = (event: any, ctx?: any) => any;

class MockPi {
	readonly handlers = new Map<string, Handler[]>();

	on(name: string, handler: Handler): void {
		const list = this.handlers.get(name) ?? [];
		list.push(handler);
		this.handlers.set(name, list);
	}

	gate(): Handler {
		return this.handlers.get("tool_call")![0];
	}
}

function guard(): Handler {
	const pi = new MockPi();
	new CommsWaitGuard().register(pi as never);
	return pi.gate();
}

function bash(command: string, extra: Record<string, unknown> = {}): any {
	return { type: "tool_call", toolName: "bash", input: { command }, ...extra };
}

test("comms wait guard: refuses comms waits in the shell", () => {
	const gate = guard();
	for (const command of [
		"pi-comms wait",
		"pi-comms wait --timeout-seconds 600",
		"pi-comms --format json --agent a wait --after 3 --timeout-ms 1000",
		"pi-comms --at node-b wait",
		"pi-comms --at=node-b session wait pi-b",
		"pi-comms session wait pi-b --cursor '{}'",
		"pi-comms --ag a \"wait\"",
		"/opt/x/pi/bin/pi-comms wait",
		"python3 pi/bin/pi-comms wait",
		"python3 -X dev ~/.pi/bin/pi-comms session wait x",
		"cd x && pi-comms wait",
		"bash -c \"pi-comms wait\"",
		"echo $(pi-comms session wait x)",
		"timeout 600 pi-comms wait",
		"env A=1 nohup pi-comms wait",
		"until pi-comms session wait x; do :; done",
	]) {
		const result = gate(bash(command));
		assertEq(result?.block, true, `must block: ${command}`);
		assertEq(result?.reason, CommsWaitGuard.REASON,
			`must name the tool: ${command}`);
	}
});

test("comms wait guard: allows every other comms verb and unrelated words", () => {
	const gate = guard();
	for (const command of [
		"pi-comms send peer --text wait",
		"pi-comms send wait hello",
		"pi-comms replay --all",
		"pi-comms session list",
		"pi-comms session inspect --name wait",
		"pi-comms session input wait --text wait",
		"pi-comms ack m1",
		"grep \"pi-comms wait\" README.md",
		"echo pi-comms wait",
		"wait",
		"npm test && wait",
		"python3 -c \"print('pi-comms wait')\"",
		"python3 -m pi_comms wait",
	]) {
		assertEq(gate(bash(command))?.block, undefined,
			`must stay allowed: ${command}`);
	}
});

test("comms wait guard: covers powershell and daemon_tasks submit only", () => {
	const gate = guard();
	assertEq(gate({
		type: "tool_call", toolName: "powershell",
		input: { command: "pi-comms wait" },
	})?.block, true, "powershell is a shell tool");
	assertEq(gate({
		type: "tool_call", toolName: "daemon_tasks",
		input: { action: "submit", command: "pi-comms session wait x" },
	})?.block, true, "submit runs the same command later");
	assertEq(gate({
		type: "tool_call", toolName: "daemon_tasks",
		input: { action: "result", id: "t" },
	}), undefined, "ticket management is untouched");
	assertEq(gate({
		type: "tool_call", toolName: "comms_session_wait",
		input: { name: "x" },
	}), undefined, "the session wait tool is untouched");
	assertEq(gate({
		type: "tool_call", toolName: "bash", input: {},
	}), undefined, "a bash call without a command is untouched");
});

test("comms wait guard: matches the extension's own transport argv", () => {
	const guard = new CommsWaitGuard();
	const line = (argv: string[]) =>
		["pi-comms", "--format", "json", "--agent", "a", ...argv].join(" ");
	assert(guard.blocks(line(CommsArgv.receive({
		after: 3, timeoutMs: 1000,
	}))), "the receiver's mailbox hold is refused");
	assert(guard.blocks(line(CommsArgv.sessionWait({
		name: "x", node: "n", timeoutMs: 5,
	}))), "the session wait transport with a node is refused");
	assert(guard.blocks(line(CommsArgv.sessionWait({ name: "x" }))),
		"the bare session wait transport is refused");
	assert(!guard.blocks(line(CommsArgv.ack({ messageIds: ["m1"] }))),
		"ack is not a wait");
	assert(!guard.blocks(line(CommsArgv.peers())), "peer list is not a wait");
	assert(!guard.blocks(line(CommsArgv.sessions({ view: "list" }))),
		"session list is not a wait");
	assert(!guard.blocks(line(CommsArgv.input({ name: "x", text: "wait" }))),
		"session input is not a wait");
});
