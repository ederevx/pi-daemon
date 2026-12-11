/**
 * pi-daemon — control endpoint parsing and the one-connection exchange.
 *
 * The two endpoint acceptance rules, partial frames, handshake refusal,
 * retained sockets and the failure names are driven through scripted
 * loopback peers.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createServer, type Socket } from "node:net";

import { test, assertEq, scratchDir, waitFor } from "./harness.ts";
import { ControlEndpoint } from "../../pi/extensions/control/endpoint.ts";
import { ControlExchange } from "../../pi/extensions/control/exchange.ts";
import { HandoverHold } from "../../pi/extensions/daemon.ts";

type Turn = (socket: Socket) => void | Promise<void>;

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** A turn that writes its chunks apart, so frames arrive in pieces. */
function say(...chunks: string[]): Turn {
	return async (socket) => {
		for (const chunk of chunks) {
			socket.write(chunk);
			await pause(10);
		}
	};
}

const OK = say('{"ok":true}\n');
const CLOSE: Turn = (socket) => { socket.destroy(); };
const SILENT: Turn = () => undefined;

/** A loopback peer playing one scripted turn per received line. */
class ScriptedPeer {
	readonly lines: Array<Record<string, unknown>> = [];
	readonly sockets = new Set<Socket>();
	private readonly turns: Turn[];
	private readonly server = createServer((socket) => this.serve(socket));

	constructor(turns: Turn[]) {
		this.turns = turns;
	}

	async start(): Promise<{ host: string; port: number; token: string }> {
		await new Promise<void>((done) =>
			this.server.listen(0, "127.0.0.1", done));
		const { port } = this.server.address() as { port: number };
		return { host: "127.0.0.1", port, token: "t" };
	}

	async stop(): Promise<void> {
		for (const socket of this.sockets) socket.destroy();
		await new Promise<void>((done) => this.server.close(() => done()));
	}

	private serve(socket: Socket): void {
		this.sockets.add(socket);
		socket.on("close", () => this.sockets.delete(socket));
		socket.on("error", () => undefined);
		let buffer = "";
		socket.on("data", (chunk: Buffer) => {
			buffer += String(chunk);
			for (let at = buffer.indexOf("\n"); at >= 0;
				at = buffer.indexOf("\n")) {
				this.lines.push(JSON.parse(buffer.slice(0, at)));
				buffer = buffer.slice(at + 1);
				void this.turns[this.lines.length - 1]?.(socket);
			}
		});
	}
}

async function withPeer(
	turns: Turn[],
	body: (
		peer: ScriptedPeer,
		at: { host: string; port: number; token: string },
	) => Promise<void>,
): Promise<void> {
	const peer = new ScriptedPeer(turns);
	const at = await peer.start();
	try {
		await body(peer, at);
	} finally {
		await peer.stop();
	}
}

async function failure(run: Promise<unknown>): Promise<string> {
	try {
		await run;
		return "resolved";
	} catch (error) {
		return (error as Error).message;
	}
}

function endpointFile(name: string, document: unknown): string {
	const path = join(scratchDir(), `control-${name}.json`);
	writeFileSync(path, JSON.stringify(document));
	return path;
}

test("control: the two endpoint rules keep their own thresholds", () => {
	for (const [name, document, typed, published] of [
		["good", { host: "h", port: 1 }, true, true],
		["string-port", { host: "h", port: "1" }, false, true],
		["empty-host", { host: "", port: 1 }, true, false],
		["zero-port", { host: "h", port: 0 }, true, false],
		["null", null, false, false],
		["scalar", 5, false, false],
	] as Array<[string, unknown, boolean, boolean]>) {
		const endpoint = new ControlEndpoint(endpointFile(name, document));
		assertEq(endpoint.typed() !== null, typed, `${name}: typed`);
		assertEq(endpoint.published() !== null, published, `${name}: published`);
	}
	const missing = new ControlEndpoint(join(scratchDir(), "control-none"));
	assertEq(missing.typed(), null, "missing: typed");
	assertEq(missing.published(), null, "missing: published");
});

test("control: frames split across chunks are reassembled", async () => {
	await withPeer([say('\n{"ok"', ':true}\n'), say('{"ok":true,', '"n":7}\n')],
		async (peer, at) => {
			const reply = await new ControlExchange(at).run({ cmd: "x" });
			assertEq(reply.n, 7, "reply");
			assertEq(peer.lines[0].cmd, "hello", "greets first");
			assertEq(peer.lines[0].token, "t", "with the token");
			assertEq(peer.lines[1].cmd, "x", "then the command");
		});
});

test("control: an ordinary exchange closes its socket", async () => {
	await withPeer([OK, OK], async (peer, at) => {
		await new ControlExchange(at).run({ cmd: "x" });
		await waitFor(() => peer.sockets.size === 0, "closed");
	});
});

test("control: only a successful retained exchange stays open", async () => {
	await withPeer([OK, OK], async (peer, at) => {
		await new ControlExchange(at).run({ cmd: "x" },
			{ retainOnSuccess: true });
		await pause(50);
		assertEq(peer.sockets.size, 1, "still held");
	});
	await withPeer([OK, say('{"ok":false}\n')], async (peer, at) => {
		await new ControlExchange(at).run({ cmd: "x" },
			{ retainOnSuccess: true });
		await waitFor(() => peer.sockets.size === 0, "a refusal is closed");
	});
});

test("control: failures keep their names", async () => {
	for (const [turns, message] of [
		[[OK, say("{bad\n")], "bad-control-line"],
		[[OK, CLOSE], "daemon-closed"],
		[[SILENT], "daemon-timeout"],
	] as Array<[Turn[], string]>) {
		await withPeer(turns, async (_peer, at) => {
			assertEq(await failure(new ControlExchange(at).run({ cmd: "x" },
				{ timeoutMs: 100 })), message);
		});
	}
	await withPeer([say('{"ok":false}\n')], async (peer, at) => {
		const reply = await new ControlExchange(at).run({ cmd: "x" });
		assertEq(reply.error, "handshake-rejected");
		assertEq(peer.lines.length, 1, "no command follows");
	});
});

test("control: an exchange runs once", async () => {
	await withPeer([OK, OK], async (_peer, at) => {
		const exchange = new ControlExchange(at);
		await exchange.run({ cmd: "x" });
		assertEq(await failure(exchange.run({ cmd: "x" })),
			"exchange-already-run");
	});
});

test("control: a hold answers false for every failed handover", async () => {
	for (const turns of [
		[say('{"ok":false}\n')],
		[OK, say('{"ok":false}\n')],
		[OK, say("null\n")],
		[OK, CLOSE],
	]) {
		await withPeer(turns, async (peer, at) => {
			const hold = new HandoverHold(endpointFile("hold", at));
			assertEq(await hold.open("/x/s.jsonl", "/x"), false);
			await waitFor(() => peer.sockets.size === 0, "hold released");
		});
	}
});

test("control: a hold keeps its connection once registered", async () => {
	await withPeer([OK, OK], async (peer, at) => {
		const hold = new HandoverHold(endpointFile("held", at));
		assertEq(await hold.open("/x/s.jsonl", "/x"), true);
		assertEq(peer.lines[1].hold, true, "asks to hold");
		await pause(50);
		assertEq(peer.sockets.size, 1, "connection kept");
	});
});
