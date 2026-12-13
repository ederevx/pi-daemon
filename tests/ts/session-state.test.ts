/**
 * The one run-state publisher: seq ordering, the abort flag, and the
 * stop-at-a-quit rule.
 *
 * The counter and the stop flag are process-wide on purpose (pi loads each
 * extension as its own module instance), so one test here drives two copies
 * of this module at once; the rest build their own isolated publishers.
 */

import { test, assert, assertEq, assertMatches } from "./harness.ts";
import {
	RunStatePublisher,
} from "../../pi/extensions/session-state/publisher.ts";

/** An isolated counter and stop flag: the shared one is process-wide. */
function publisher(): RunStatePublisher {
	return new RunStatePublisher();
}

function recorder(): {
	calls: string[][];
	exec: (a: string[]) => Promise<void>;
} {
	const calls: string[][] = [];
	return {
		calls,
		exec: async (args: string[]) => {
			calls.push(args);
		},
	};
}

test("session-state: a publish carries the state, a seq and no abort", async () => {
	const { calls, exec } = recorder();
	await publisher().publish(exec, "pi-a", "busy");
	assertEq(calls.length, 1, "one call");
	assertMatches(calls[0].join(" "),
		/^state pi-a busy --seq \d+ --turn \d+ --pid \d+$/,
		"state, session, state, seq, its model turn, the publishing process");
});

test("session-state: a begun model turn is the number a publish carries", async () => {
	const { calls, exec } = recorder();
	const writer = publisher();
	assertEq(writer.beginTurn(), 1, "the first model turn is turn one");
	await writer.publish(exec, "pi-a", "busy");
	assertEq(writer.beginTurn(), 2, "a later turn of the same run climbs");
	await writer.publish(exec, "pi-a", "busy");
	assertMatches(calls[0].join(" "), / --turn 1 /, "the first turn's number");
	assertMatches(calls[1].join(" "), / --turn 2 /, "the second turn's number");
});

test("session-state: two publishers share one counter", async () => {
	// pi loads daemon.ts and offload.ts as separate module instances, so a
	// module-level singleton would give each its own counter and one
	// publisher's stamps would sink under the other's for good. A
	// cache-busting specifier is that same duplication inside one process.
	const copy = await import(
		"../../pi/extensions/session-state/publisher.ts?copy=2");
	assert(copy.RunStatePublisher !== RunStatePublisher, "two module copies");
	const { calls, exec } = recorder();
	// One process-wide record stands for the one globalThis object both
	// module copies reach through the registered symbol.
	await copy.RunStatePublisher.shared.publish(exec, "pi-b", "busy");
	await RunStatePublisher.shared.publish(exec, "pi-b", "idle", true);
	assertEq(Number(calls[1][4]), Number(calls[0][4]) + 1,
		"one counter for the process");
});

test("session-state: an aborted idle publish says so", async () => {
	const { calls, exec } = recorder();
	await publisher().publish(exec, "pi-c", "idle", true);
	assertMatches(calls[0].join(" "), / --aborted$/, "abort flag rides along");
});

test("session-state: only an idle publish names why it is idle", async () => {
	const { calls, exec } = recorder();
	const writer = publisher();
	await writer.publish(exec, "pi-f", "busy", false, "settled");
	await writer.publish(exec, "pi-f", "idle", false, "settled");
	await writer.publish(exec, "pi-f", "idle");
	assertEq(calls[0].includes("--origin"), false,
		"a busy publish carries no origin");
	assertMatches(calls[1].join(" "), / --origin settled$/,
		"a settled idle says so");
	assertEq(calls[2].includes("--origin"), false,
		"an idle publish that names no origin leaves it off");
});

test("session-state: a failing publish never throws", async () => {
	await publisher().publish(async () => {
		throw new Error("daemon down");
	}, "pi-d", "idle");
	// A host that throws before it has a promise to reject: the caller is a
	// turn about to work, so the publish must stay silent, not abort it.
	await publisher().publish(() => {
		throw new Error("no such command");
	}, "pi-d", "idle");
});

test("session-state: a quit stops every publisher", async () => {
	// The copy is the other extension's instance of this module: the stop
	// must reach it too, or one extension keeps publishing a dying run as
	// idle. Lifted afterwards, so the flag guards the session that quit and
	// not the process it lived in.
	const copy = await import(
		"../../pi/extensions/session-state/publisher.ts?copy=2");
	const { calls, exec } = recorder();
	copy.RunStatePublisher.shared.stop("quit");
	await RunStatePublisher.shared.publish(exec, "pi-e", "idle");
	assertEq(calls.length, 0, "a dying runtime publishes nothing");
	await RunStatePublisher.shared.publish(exec, "pi-e", "idle", true);
	assertEq(calls.length, 0, "nor does an aborted one");
	RunStatePublisher.shared.resume();
});

test("session-state: a reload keeps publishing, with one climbing seq", async () => {
	const { calls, exec } = recorder();
	// A reload or a session switch replaces the runtime inside the same
	// process. Stopping there would silence every later turn for the life
	// of the process, and an idle record is what a death then reads as.
	for (const reason of ["reload", "new", "resume", "fork"]) {
		const copy = await import(
			`../../pi/extensions/session-state/publisher.ts?copy=${reason}`);
		copy.RunStatePublisher.shared.stop(reason);
		await copy.RunStatePublisher.shared.publish(exec, "pi-f", "busy");
	}
	assertEq(calls.length, 4, "the replacement runtime publishes");
	const first = Number(calls[0][4]);
	assertEq(calls.map((c) => Number(c[4]) - first).join(","), "0,1,2,3",
		"seq keeps climbing, so no publisher is dropped as stale");
});

test("session-state: a reload continues the record an older release left", async () => {
	// An upgrade reloads new code over the record an older release left, so
	// its key and fields are a contract between releases - including the ones
	// that release never wrote.
	const key = Symbol.for("pi-daemon.session-state.publisher");
	const held = (globalThis as any)[key];
	const before = held.seq as number;
	const legacy = { seq: held.seq, stopped: false };
	(globalThis as any)[key] = legacy;
	try {
		const copy = await import(
			"../../pi/extensions/session-state/publisher.ts?copy=legacy");
		const { calls, exec } = recorder();
		assertEq(copy.RunStatePublisher.shared.beginTurn(), 1,
			"a record without a turn counter begins at one");
		await copy.RunStatePublisher.shared.publish(exec, "pi-h", "busy");
		assertEq(calls.length, 1, "the reload publishes");
		assertEq(Number(calls[0][4]), before, "the held counter is continued");
		assertEq(calls[0].join(" ").includes("--turn 1"), true,
			"the turn it began is published");
		assertEq(legacy.stopped, false, "the held stop flag survives");
		legacy.stopped = true;
		await copy.RunStatePublisher.shared.publish(exec, "pi-h", "idle");
		assertEq(calls.length, 1, "the held stop flag is obeyed");
	} finally {
		(globalThis as any)[key] = held;
	}
});

test("session-state: a constructed publisher is isolated", async () => {
	const { calls, exec } = recorder();
	const stopped = new RunStatePublisher();
	stopped.stop("quit");
	await stopped.publish(exec, "pi-g", "busy");
	assertEq(calls.length, 0, "its own stop flag");
	await publisher().publish(exec, "pi-g", "busy");
	assertEq(calls[0][4], "0", "its own counter, unstopped");
});

/** A daemon that answers a publication with the activity contract. */
function answering(accepted: (seq: number) => boolean = () => true): {
	calls: string[][];
	exec: (args: string[]) => Promise<unknown>;
} {
	const calls: string[][] = [];
	return {
		calls,
		exec: async (args: string[]) => {
			calls.push(args);
			const seq = Number(args[args.indexOf("--seq") + 1]);
			return { code: 0, stdout: JSON.stringify({
				activityVersion: 1, accepted: accepted(seq) }) };
		},
	};
}

/** Let a zero-length sample interval fire. */
function settle(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 5));
}

/** One publisher whose activity samples are immediate. */
function sampling(previewChars = 64): RunStatePublisher {
	const writer = publisher();
	writer.configureActivity({ previewChars, intervalMs: 0, arguments: true });
	return writer;
}

test("session-state: a sample is fenced by the publication it belongs to", async () => {
	const { calls, exec } = answering();
	const writer = sampling();
	await writer.publish(exec, "pi-a", "busy");
	assertEq(calls[0].includes("--activity"), false,
		"the first publish is coarse: the daemon has not answered yet");
	writer.beginActivity("call-1", "bash", { command: "make" });
	await settle();
	const sample = calls[calls.length - 1];
	assert(sample.includes("--activity"), "the sample names the tool");
	assert(sample.includes("--activity-base"), "and the fence it belongs to");
	const base = sample[sample.indexOf("--activity-base") + 1];
	assertEq(base, calls[0][calls[0].indexOf("--seq") + 1],
		"the fence is the accepted ordinary sequence");
	assert(sample[sample.indexOf("--activity") + 1].includes("make"),
		"the command rides along");
});

test("session-state: a daemon that does not answer never gets a sample", async () => {
	const calls: string[][] = [];
	const writer = sampling();
	await writer.publish(async (args: string[]) => {
		calls.push(args);
	}, "pi-a", "busy");
	writer.beginActivity("call-1", "bash", { command: "make" });
	await settle();
	assertEq(calls.length, 1, "no sample is launched");
	assertEq(calls[0].includes("--activity"), false, "and nothing is named");
});

test("session-state: a new ordinary publication withdraws the fence", async () => {
	const { calls, exec } = answering();
	const writer = sampling();
	await writer.publish(exec, "pi-a", "busy");
	writer.beginActivity("call-1", "read", { path: "a.ts" });
	// The state moved, so the fence moves with it: whatever sample the
	// tracker sends is bound to the new publication, never the old one.
	await writer.publish(exec, "pi-a", "busy");
	await settle();
	const sample = calls[calls.length - 1];
	assert(sample.includes("--activity"), "the sample follows the receipt");
	const base = sample[sample.indexOf("--activity-base") + 1];
	assertEq(base, calls[calls.length - 2][calls[calls.length - 2]
		.indexOf("--seq") + 1], "fenced by the new publication");
});

test("session-state: an idle publish drops what was running", async () => {
	const { calls, exec } = answering();
	const writer = sampling();
	await writer.publish(exec, "pi-a", "busy");
	writer.beginActivity("call-1", "bash", { command: "make" });
	await writer.publish(exec, "pi-a", "idle", false, "settled");
	await settle();
	assertEq(calls.length, 2, "the idle publication is all that was sent");
});

test("session-state: a settlement cancels a pending sample", async () => {
	const { calls, exec } = answering();
	const writer = sampling();
	await writer.publish(exec, "pi-a", "busy");
	writer.beginActivity("call-1", "bash", { command: "make" });
	writer.resetActivity();
	await settle();
	assertEq(calls.length, 1, "no sample outlives the run it described");
});

test("session-state: a refused publish leaves no fence at all", async () => {
	const { calls, exec } = answering((seq) => seq === 0);
	const writer = sampling();
	await writer.publish(exec, "pi-a", "busy");
	await writer.publish(exec, "pi-a", "busy");
	writer.beginActivity("call-1", "bash", { command: "make" });
	await settle();
	assertEq(calls.some((call) => call.includes("--activity")), false,
		"a state the daemon refused may not be sampled against");
});

test("session-state: a reload disposes the activity of the runtime it replaced", async () => {
	const { calls, exec } = answering();
	const writer = sampling();
	await writer.publish(exec, "pi-a", "busy");
	writer.beginActivity("call-1", "bash", { command: "make" });
	writer.stop("reload");
	await settle();
	assertEq(calls.length, 1, "the replaced runtime's timer is gone");
	// The replacement runtime publishes again, and a sample needs its own
	// receipt before anything may be named.
	await writer.publish(exec, "pi-a", "busy");
	writer.configureActivity({ previewChars: 64, intervalMs: 0,
		arguments: true });
	writer.beginActivity("call-2", "read", { path: "b.ts" });
	await settle();
	const sample = calls[calls.length - 1];
	assert(sample.includes("--activity"), "the new runtime samples");
	assert(sample[sample.indexOf("--activity") + 1].includes("b.ts"),
		"and names its own command");
});

test("session-state: a blocked call keeps the state waiting through a release", async () => {
	const { calls, exec } = answering();
	const writer = sampling();
	await writer.publish(exec, "pi-a", "busy");
	writer.beginActivity("call-1", "comms_session_wait", { name: "pi-b" });
	writer.beginActivity("call-2", "comms_session_wait", { name: "pi-c" });
	writer.setWaiting(true, "call-1");
	writer.setWaiting(true, "call-2");
	await writer.publish(exec, "pi-a", "waiting");
	writer.setWaiting(false, "call-2");
	writer.endActivity("call-2");
	// One blocked call is left, so the release still reports a wait.
	await writer.publish(exec, "pi-a", "busy");
	assertEq(calls[calls.length - 1][2], "waiting",
		"the session is waiting while a call still blocks");
});
