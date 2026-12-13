/**
 * The tool activity one hosted session publishes: what it names, which
 * invocation it names, and when a sample costs a publication.
 *
 * The class owns the description and the coalescing; the publisher owns the
 * launch. Every case here drives a zero-length interval, so a sample is one
 * macrotask away and no test sleeps on a wall clock.
 */

import { test, assert, assertEq } from "./harness.ts";
import {
	RunActivity,
	type PublishedActivity,
} from "../../pi/extensions/session-state/activity.ts";

interface Harness {
	activity: RunActivity;
	emitted: Array<PublishedActivity | undefined>;
}

/** One tracker over a zero-length interval, recording what it emits. */
function harness(options: {
	arguments?: boolean;
	previewChars?: number;
} = {}): Harness {
	const emitted: Array<PublishedActivity | undefined> = [];
	let id = 0;
	const activity = new RunActivity(
		{
			previewChars: options.previewChars ?? 96,
			intervalMs: 0,
			arguments: options.arguments ?? true,
		},
		() => ++id,
		async (value) => {
			emitted.push(value);
			return true;
		},
	);
	return { activity, emitted };
}

/** Let the sampling timer run. */
function settle(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 5));
}

test("session-activity: a bash call is named by its command line", async () => {
	const { activity, emitted } = harness();
	activity.begin("call-1", "bash", { command: "npm test" });
	await settle();
	assertEq(emitted.length, 1, "one sample");
	assertEq(emitted[0]?.tool, "bash", "the tool");
	assertEq(emitted[0]?.detail, "npm test", "the command");
});

test("session-activity: a file tool is named by its path", async () => {
	const { activity, emitted } = harness();
	activity.begin("call-1", "edit", { path: "src/a.ts" });
	await settle();
	assertEq(emitted[0]?.detail, "src/a.ts", "the edited path");
});

test("session-activity: an unknown tool is named by its name alone", async () => {
	const { activity, emitted } = harness();
	activity.begin("call-1", "consult", { brief: "a secret brief" });
	await settle();
	assertEq(emitted[0]?.detail, undefined, "no argument is guessed");
});

test("session-activity: argument previews can be turned off at the source", async () => {
	const { activity, emitted } = harness({ arguments: false });
	activity.begin("call-1", "bash", { command: "npm test" });
	await settle();
	assertEq(emitted[0]?.detail, undefined, "the tool is named, not its work");
});

test("session-activity: shell source is suppressed, never sanitized", async () => {
	const { activity, emitted } = harness();
	activity.begin("call-1", "bash", {
		command: "cat <<'EOF' > /tmp/x\nsecret body\nEOF",
	});
	activity.begin("call-2", "bash", { command: "curl --header 'auth: x' u" });
	activity.begin("call-3", "bash",
		{ command: "TOKEN=abc123 ./login --token abc123" });
	await settle();
	assert(emitted.every((activity) => activity?.detail === undefined),
		"no program body or named secret is shown");
	assert(emitted.every((activity) => activity?.tool === "bash"),
		"the tool is still named");
});

test("session-activity: a detail is clipped to its configured length", async () => {
	const { activity, emitted } = harness({ previewChars: 12 });
	activity.begin("call-1", "bash", { command: "echo " + "y".repeat(100) });
	await settle();
	assert((emitted[0]?.detail ?? "").length <= 12, "the detail is bounded");
	assert((emitted[0]?.detail ?? "").endsWith("…"), "the clip is marked");
});

test("session-activity: a burst inside one interval publishes its last call", async () => {
	const { activity, emitted } = harness();
	activity.begin("read-1", "read", { path: "a.ts" });
	activity.end("read-1");
	activity.begin("edit-1", "edit", { path: "b.ts" });
	activity.end("edit-1");
	activity.begin("bash-1", "bash", { command: "make" });
	await settle();
	assertEq(emitted.length, 1, "one publication for the burst");
	assertEq(emitted[0]?.detail, "make", "what was running when it fired");
});

test("session-activity: a call that ends before its sample publishes nothing", async () => {
	const { activity, emitted } = harness();
	activity.begin("call-1", "read", { path: "a.ts" });
	activity.end("call-1");
	await settle();
	assertEq(emitted.length, 0, "a short call costs no publication");
});

test("session-activity: an unchanged command is published once", async () => {
	const { activity, emitted } = harness();
	activity.begin("call-1", "bash", { command: "pytest" });
	await settle();
	await settle();
	assertEq(emitted.length, 1, "nothing changed, so nothing is published");
});

test("session-activity: ending a published call clears it", async () => {
	const { activity, emitted } = harness();
	activity.begin("call-1", "bash", { command: "pytest" });
	await settle();
	activity.end("call-1");
	await settle();
	assertEq(emitted.length, 2, "the clear is its own publication");
	assertEq(emitted[1], undefined, "nothing is running now");
});

test("session-activity: a late end cannot clear a newer invocation", async () => {
	const { activity, emitted } = harness();
	activity.begin("call-1", "bash", { command: "first" });
	activity.end("call-1");
	activity.begin("call-2", "bash", { command: "second" });
	activity.end("call-1");
	await settle();
	assertEq(emitted.length, 1, "one publication");
	assertEq(emitted[0]?.detail, "second", "the newer call survives");
});

test("session-activity: ending a sibling restores the earlier invocation", async () => {
	const { activity, emitted } = harness();
	activity.begin("call-1", "bash", { command: "sleep 1" });
	activity.begin("call-2", "read", { path: "b.ts" });
	assertEq(activity.current()?.detail, "b.ts", "the newest call is current");
	activity.end("call-2");
	assertEq(activity.current()?.detail, "sleep 1", "the sibling is restored");
	activity.end("call-1");
	assertEq(activity.current(), undefined, "no call is left");
	await settle();
	assertEq(emitted[0], undefined, "the clear is published");
});

test("session-activity: a blocked call is the one the record names", async () => {
	const { activity } = harness();
	activity.begin("call-1", "bash", { command: "make" });
	activity.begin("call-2", "comms_session_wait", { name: "pi-b" });
	activity.waiting("call-1", true);
	assertEq(activity.current()?.detail, "make",
		"the blocked call outranks the newer one");
	assertEq(activity.blocked(), true, "the session is waiting, not busy");
	activity.waiting("call-1", false);
	assertEq(activity.current()?.detail, "pi-b",
		"the newer call becomes current again");
	assertEq(activity.blocked(), false, "nothing is blocked");
});

test("session-activity: a reset ends every call and its timer", async () => {
	const { activity, emitted } = harness();
	activity.begin("call-1", "bash", { command: "make" });
	activity.reset();
	await settle();
	assertEq(emitted.length, 0, "a reset run publishes nothing");
	assertEq(activity.current(), undefined, "no call survives the reset");
});

test("session-activity: a refused sample stays owed and a retry sends it", async () => {
	const emitted: Array<PublishedActivity | undefined> = [];
	let id = 0;
	let accept = false;
	const activity = new RunActivity(
		{ previewChars: 96, intervalMs: 0, arguments: true },
		() => ++id,
		async (value) => {
			emitted.push(value);
			return accept;
		},
	);
	activity.begin("call-1", "bash", { command: "make" });
	await settle();
	assertEq(emitted.length, 1, "the first sample was refused");
	accept = true;
	activity.retry();
	await settle();
	assertEq(emitted.length, 2, "the retry sends the same invocation");
	assertEq(emitted[1]?.detail, "make", "the pending command, not a new one");
});

test("session-activity: a command sample is retried only once it changed", async () => {
	const emitted: Array<PublishedActivity | undefined> = [];
	let id = 0;
	const activity = new RunActivity(
		{ previewChars: 96, intervalMs: 0, arguments: true },
		() => ++id,
		async (value) => {
			emitted.push(value);
			return true;
		},
	);
	activity.begin("call-1", "read", { path: "a.ts" });
	await settle();
	activity.retry();
	await settle();
	assertEq(emitted.length, 1, "an accepted sample is not resent");
});

test("session-activity: a closed tracker never publishes again", async () => {
	const { activity, emitted } = harness();
	activity.close();
	activity.begin("call-1", "bash", { command: "make" });
	await settle();
	assertEq(emitted.length, 0, "a replaced runtime is silent");
});

test("session-activity: a retry requested during a launch is not swallowed", async () => {
	const emitted: Array<PublishedActivity | undefined> = [];
	let settleLaunch: ((accepted: boolean) => void) | undefined;
	let id = 0;
	const activity = new RunActivity(
		{ previewChars: 96, intervalMs: 0, arguments: true },
		() => ++id,
		(value) => {
			emitted.push(value);
			return new Promise<boolean>((resolve) => {
				settleLaunch = resolve;
			});
		},
	);
	activity.begin("call-1", "bash", { command: "make" });
	await settle();
	activity.retry();
	await settle();
	assertEq(emitted.length, 1, "the launch is still out");
	settleLaunch?.(false);
	await settle();
	assertEq(emitted.length, 2, "a refused launch is followed by the retry");
	assertEq(emitted[1]?.detail, "make", "the same pending command");
});

test("session-activity: a credential in an argument hides the argument", async () => {
	const emitted: Array<PublishedActivity | undefined> = [];
	let id = 0;
	const activity = new RunActivity(
		{ previewChars: 96, intervalMs: 0, arguments: true },
		() => ++id,
		async (value) => {
			emitted.push(value);
			return true;
		},
	);
	activity.begin("call-1", "bash",
		{ command: "curl -u alice:example https://example.invalid" });
	await settle();
	assertEq(emitted[0]?.tool, "bash", "the tool is still named");
	assertEq(emitted[0]?.detail, undefined, "the credential is not");
	const cases: Array<[string, string]> = [
		["call-2", "curl https://alice:example@example.invalid/x"],
		["call-3", "curl -ualice:example https://example.invalid"],
		["call-4", "sh -c 'printf example'"],
	];
	for (const [callId, command] of cases) {
		const before = emitted.length;
		activity.begin(callId, "bash", { command });
		await settle();
		assertEq(emitted.length, before + 1, `${callId} was sampled`);
		assertEq(emitted[emitted.length - 1]?.tool, "bash",
			`${callId} still names the tool`);
		assertEq(emitted[emitted.length - 1]?.detail, undefined,
			`${callId} suppresses its argument`);
	}
});
