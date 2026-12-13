/** pi-daemon — the offload extension's behavior, pinned at its public surface. */

import {
  createEventBus, DEFAULT_MAX_LINES, getShellConfig, initTheme,
} from "@earendil-works/pi-coding-agent";

import { test, assert, assertEq, waitFor, withEnv } from "./harness.ts";
import { ProcessRunner } from "../../pi/extensions/daemon.ts";
import {
  default as factory, formatResult, TicketClient,
} from "../../pi/extensions/offload.ts";
import { WaitCancelled } from "../../pi/extensions/tickets/group-wait.ts";

interface Reply { code: number; stdout: string; stderr: string; killed: boolean }
type Part = Partial<Reply>;
type Script = Record<string, (call: string[]) => Part | Promise<Part>>;

const OK: Reply = { code: 0, stdout: "", stderr: "", killed: false };
const UNHOSTED = { PI_HOSTED_SESSION: undefined, PI_SESSION_FILE: undefined };

function record(id: string, status = "done", over: Record<string, unknown> = {}) {
  return { id, session: "abc", cwd: "/w", command: `cmd ${id}`, kind: "shell",
    status, created: 1, started: 1, finished: null,
    exit: status === "running" ? null : 0, term: null, truncated: false,
    error: null, ...over };
}

function lines(...tickets: unknown[]): Part {
  return { stdout: tickets.map((t) => JSON.stringify(t)).join("\n") };
}

function output(text: string) {
  return (call: string[]): Part => ({
    stdout: call[2] === "0" ? Buffer.from(text).toString("base64") : "",
  });
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class Host {
  readonly events = createEventBus();
  readonly calls: string[][] = [];
  readonly sent: Array<{ message: any; options: any }> = [];
  readonly tools = new Map<string, any>();
  readonly commands = new Map<string, any>();
  readonly registered: string[] = [];
  private readonly hooks = new Map<string, any>();

  constructor(private readonly script: Script = {}, private readonly cwd = "/w") {
    factory(this as never);
  }

  async exec(_file: string, args: string[]): Promise<Reply> {
    const call = /(^|[\\/])pi-rc$/.test(args[0] ?? "") ? args.slice(1) : args;
    this.calls.push(call[0] === "state" ? call.slice(0, 3) : call);
    return { ...OK, ...await this.script[call[0]]?.(call) };
  }
  sendMessage(message: unknown, options: unknown): Promise<void> {
    this.sent.push({ message, options });
    return Promise.resolve();
  }
  registerTool(tool: any): void {
    this.registered.push(tool.name);
    this.tools.set(tool.name, tool);
  }
  registerCommand(name: string, def: unknown): void {
    this.registered.push(`/${name}`);
    this.commands.set(name, def);
  }
  registerMessageRenderer(name: string): void { this.registered.push(`card:${name}`); }
  on(name: string, hook: unknown): void {
    this.registered.push(`on:${name}`);
    this.hooks.set(name, hook);
  }
  emit(name: string, event: unknown): Promise<void> {
    return this.hooks.get(name)(event, this.context());
  }
  run(tool: string, params: unknown, signal?: AbortSignal,
    onUpdate?: () => void): Promise<any> {
    return this.tools.get(tool).execute(
      "call", params, signal, onUpdate, this.context());
  }
  named(verb: string): string[][] {
    return this.calls.filter((call) => call[0] === verb);
  }
  private context() {
    return {
      sessionManager: {
        getSessionId: () => "s", getSessionFile: () => "/x/abc.jsonl",
      },
      cwd: this.cwd, mode: "cli", hasPendingMessages: () => false,
    };
  }
}

function clientOf(reply: () => Part) {
  const calls: string[][] = [];
  const client = new TicketClient(new ProcessRunner(async (_file, args) => {
    calls.push(args);
    return { ...OK, ...reply() };
  }, "linux"));
  return { client, calls };
}

async function failure(run: () => Promise<unknown>): Promise<any> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

test("offload owners: registration order", () => {
  assertEq(new Host().registered.join(),
    "card:daemon-task,bash,tool_completion,daemon_tasks," +
    "on:session_start,on:session_shutdown,/daemon-tasks");
});

test("offload owners: the client's argv and reply framing", async () => {
  let stdout = "noise\nticket t-7\n";
  const { client, calls } = clientOf(() => ({ stdout }));
  assertEq(await client.submit("s", "/w", "a b", { X: "1", Y: "2" }, 7), "t-7");
  await client.submit("s", "/w", "a", {}, 0);
  await client.submit("s", "/w", "a", {}, NaN);
  stdout = `${JSON.stringify(record("t-1"))}\nextra`;
  assertEq((await client.wait("t-1", 0)).id, "t-1");
  await client.wait("t-1", 300);
  await client.cancel("t-1");
  stdout = `${JSON.stringify(record("t-1"))}\n\n${JSON.stringify(record("t-2"))}\n`;
  assertEq((await client.list()).map((t) => t.id).join(), "t-1,t-2");
  await client.list("abc");
  assertEq(await client.remove("t-1"), "t-1");
  stdout = "raw";
  assertEq(JSON.stringify(await client.getOutput("t-1")), JSON.stringify(
    { ok: true, id: "t-1", status: "unknown", exit: null, output: "raw" }));
  stdout = Buffer.from([0xff, 0x00]).toString("base64") + "\n";
  const chunk = await client.outputFrom("t-1", 5);
  assertEq(`${chunk.data.toString("hex")} ${chunk.next}`, "ff00 7");
  assertEq(JSON.stringify(calls), JSON.stringify([
    ["ticket-submit", "--session", "s", "--cwd", "/w", "--env", "X=1",
      "--env", "Y=2", "--timeout", "7", "--", "a b"],
    ["ticket-submit", "--session", "s", "--cwd", "/w", "--", "a"],
    ["ticket-submit", "--session", "s", "--cwd", "/w", "--", "a"],
    ["ticket-wait", "t-1"],
    ["ticket-wait", "t-1", "300"],
    ["ticket-cancel", "t-1"],
    ["ticket-wait", "t-1"],
    ["ticket-list"],
    ["ticket-list", "abc"],
    ["ticket-remove", "t-1"],
    ["ticket-output", "t-1", "--json"],
    ["ticket-output", "t-1", "5"],
  ]));
});

test("offload owners: the client's failure mapping", async () => {
  const table: Array<[Part, string, boolean]> = [
    [{ code: 4 }, "background service is not running", false],
    [{ code: 7 }, "submit outcome unknown (connection lost mid-request)", true],
    [{ code: 1, stderr: " boom \n", stdout: "x" }, "boom", false],
    [{ code: 1, stdout: " out " }, "out", false],
    [{ code: 137 }, "pi-rc exit 137 without output (abnormal death)", true],
    [{ stdout: "queued" }, "unexpected ticket-submit reply: queued", false],
  ];
  for (const [reply, message, ambiguous] of table) {
    const error = await failure(() =>
      clientOf(() => reply).client.submit("s", "/w", "a", {}));
    assertEq(error.message, message);
    assertEq(error.ambiguous, ambiguous, message);
  }
  const spawn = clientOf(() => { throw new Error("ENOENT"); }).client;
  assertEq((await failure(() => spawn.list())).message,
    "pi-rc failed: Error: ENOENT");
  assertEq((await failure(() => spawn.list(undefined, AbortSignal.abort())))
    instanceof WaitCancelled, true);
  const { client } = clientOf(() => ({ stdout: '{"id":1}' }));
  assertEq((await failure(() => client.wait("t-1", 0))).message,
    "malformed ticket record");
  assertEq((await failure(() => client.wait("t-1", 0, AbortSignal.abort())))
    instanceof WaitCancelled, true);
});

test("offload owners: the whole output is byte-faithful and bounded", async () => {
  const endless = clientOf(() => ({ stdout: "YQ==" }));
  assertEq(await endless.client.outputAll("t-1"), "a".repeat(256));
  assertEq(endless.calls.length, 256);
  assertEq(endless.calls[255].join(" "), "ticket-output t-1 255");
  const bytes = [[0xc3], [0xa9], []];
  const split = clientOf(() => (
    { stdout: Buffer.from(bytes.shift()!).toString("base64") }));
  assertEq(await split.client.outputAll("t-1"), "\u00e9");
});

test("offload owners: the result text and its limits", () => {
  const failed = record("t-1", "failed", { exit: 3, error: "boom" });
  assertEq(formatResult({ ...failed, cost: { total: 0.5 }, totalTokens: 12 } as never, ""),
    "ticket t-1 failed exit 3 (boom) · $0.5000 · 12 tok");
  assertEq(formatResult({ ...failed, usage: { totalTokens: 9, cost: { total: 2 } } } as never, "o"),
    "ticket t-1 failed exit 3 (boom) · $2.0000 · 9 tok\no");
  assertEq(formatResult(record("t-1", "running") as never, ""), "ticket t-1 running");
  const all = Array.from({ length: DEFAULT_MAX_LINES + 1 }, (_, i) => String(i));
  assertEq(formatResult(record("t-1") as never, all.join("\n")),
    `ticket t-1 done exit 0\n${all.slice(1).join("\n")}\n` +
    `[Output truncated: ${DEFAULT_MAX_LINES} of ${DEFAULT_MAX_LINES + 1} lines kept]`);
});

test("offload owners: one delivery polls in 300s rounds, then steers", async () => {
  await withEnv(UNHOSTED, async () => {
    let waits = 0;
    const host = new Host({
      "ticket-submit": () => ({ stdout: "ticket t-1\n" }),
      "ticket-wait": () => lines(record("t-1", ++waits < 3 ? "running" : "done")),
      "ticket-output": output("out"),
    });
    const answer = await host.run("daemon_tasks",
      { action: "submit", command: "echo hi", timeoutSeconds: 7 });
    assertEq(answer.content[0].text,
      "ticket t-1 queued: echo hi\nThe result will be delivered automatically " +
      "when it finishes; daemon_tasks status/result t-1 checks or fetches it sooner.");
    await waitFor(() => host.sent.length === 1, "delivered");
    const wait = ["ticket-wait", "t-1", "300"];
    assertEq(JSON.stringify(host.calls), JSON.stringify([
      ["ticket-submit", "--session", "abc", "--cwd", "/w", "--env",
        `PI_SHELL=${getShellConfig().shell}`, "--timeout", "7", "--", "echo hi"],
      wait, wait, wait,
      ["ticket-output", "t-1", "0"], ["ticket-output", "t-1", "3"],
      ["state", "standalone", "busy"],
    ]));
    const { message, options } = host.sent[0];
    assertEq(message.content,
      "Background task finished: echo hi\nticket t-1 done exit 0\nout");
    assertEq(`${message.customType} ${message.display} ${message.details.ticket.id}`,
      "daemon-task true t-1");
    assertEq(JSON.stringify(options), '{"triggerTurn":true,"deliverAs":"steer"}');
  });
});

test("offload owners: which calls silence an armed delivery", async () => {
  const result = (waitSeconds: number) => (host: Host) =>
    host.run("daemon_tasks", { action: "result", id: "t-1", waitSeconds });
  const cases: Array<[string, boolean, (host: Host) => Promise<unknown>, number]> = [
    ["shutdown", true, (h) => h.emit("session_shutdown", { reason: "reload" }), 0],
    ["cancel", true, (h) => h.run("daemon_tasks", { action: "cancel", id: "t-1" }), 0],
    ["an observed wait", true, result(5), 0],
    // A list hit is not a probe, so it leaves the delivery armed.
    ["a listed waitSeconds=0", true, result(0), 1],
    ["a probed waitSeconds=0", false, result(0), 0],
  ];
  for (const [name, listed, act, delivered] of cases) {
    let release = (_part: Part): void => {};
    const held = new Promise<Part>((resolve) => { release = resolve; });
    const host = new Host({
      "ticket-submit": () => ({ stdout: "ticket t-1\n" }),
      "ticket-wait": (call) => call[2] ? held : lines(record("t-1")),
      "ticket-list": () => listed ? lines(record("t-1")) : {},
      "ticket-output": output("out"),
    });
    await host.run("daemon_tasks", { action: "submit", command: "echo hi" });
    await act(host);
    release(lines(record("t-1")));
    await pause(30);
    assertEq(host.sent.length, delivered, name);
  }
});

test("offload owners: a session start re-arms only running tickets", async () => {
  const host = new Host({
    "ticket-list": () => lines(record("t-1", "running"), record("t-2")),
    "ticket-wait": () => lines(record("t-1")),
  });
  await host.emit("session_start", {});
  await waitFor(() => host.sent.length === 1, "delivered");
  assertEq(host.named("ticket-list")[0].join(" "), "ticket-list abc");
  assertEq(JSON.stringify(host.named("ticket-wait")),
    '[["ticket-wait","t-1","300"]]');
});

test("offload owners: the release texts", async () => {
  const running = new Host({
    "ticket-list": () => lines(record("t-1", "running"), record("t-2", "running")),
  });
  const one = await running.run("daemon_tasks", { action: "result", id: "t-1" });
  assertEq(one.content[0].text,
    "ticket t-1 still running: cmd t-1\nThe result will still be delivered " +
    "automatically when it finishes, or re-call daemon_tasks result t-1 with " +
    "wait to block again (the wait is interruptible and yields early when a " +
    "message is queued).");
  assertEq(one.details.ticket.id, "t-1");
  const many = "Their results will still be delivered automatically when they " +
    "finish, or re-call daemon_tasks result with ids IDS and wait to block " +
    "again (the wait is interruptible and yields early when a message is queued).";
  const two = await running.run("daemon_tasks",
    { action: "result", ids: ["t-1", "t-2"] });
  assertEq(two.content[0].text,
    "Still running: t-1 (cmd t-1), t-2 (cmd t-2)\n" + many.replace("IDS", "t-1,t-2"));
  assertEq(two.details.tickets.length, 2);
  assertEq(running.named("state").length, 0, "a probe publishes no state");

  const broken = new Host({
    "ticket-list": () => lines(record("t-1"), record("t-2", "running")),
    "ticket-wait": () => lines(record("t-1")),
    "ticket-output": () => ({ code: 1, stderr: "boom" }),
  });
  const mixed = await broken.run("daemon_tasks",
    { action: "result", ids: ["t-1", "t-2"] });
  assertEq(mixed.content[0].text,
    "ticket t-1 done: output fetch failed (boom); its result will still be " +
    "delivered automatically.\nStill running: t-2 (cmd t-2)\n" +
    many.replace("IDS", "t-2"));
  assertEq(broken.named("ticket-wait")[0].join(" "), "ticket-wait t-1 300",
    "a failed fetch re-arms delivery");
});

test("offload owners: an early watch release keeps the streamed tail", async () => {
  const controller = new AbortController();
  const host = new Host({
    "ticket-list": () => lines(record("t-1", "running")),
    "ticket-output": output("out"),
  });
  const answer = await host.run("daemon_tasks", { action: "watch", id: "t-1" },
    controller.signal, () => controller.abort());
  assertEq(answer.content[0].text,
    "ticket t-1 running\nout\n[watch released early; the ticket keeps running " +
    "and its result will still be delivered when it finishes]");
  assertEq(host.named("state").map((call) => call[2]).join(), "waiting,busy");
});

test("offload owners: the tool's list, cancel and refusal texts", async () => {
  let listed: Part = {};
  const host = new Host({
    "ticket-list": () => listed,
    "ticket-wait": () => lines(record("t-1", "cancelled", { error: "stopped" })),
  });
  const run = async (params: unknown) =>
    (await host.run("daemon_tasks", params)).content[0].text;
  assertEq(await run({ action: "list" }), "no tickets for this session");
  listed = lines(record("t-1", "done", { command: "x".repeat(81) }));
  assertEq(await run({ action: "list" }), `t-1\tdone\t${"x".repeat(77)}...`);
  assertEq(await run({ action: "cancel", id: "t-1" }),
    "ticket t-1 cancelled (stopped)");
  for (const [params, message] of [
    [{ action: "submit" }, "submit needs a command"],
    [{ action: "status" }, "status needs a ticket id"],
    [{ action: "cancel" }, "cancel needs a ticket id"],
    [{ action: "remove" }, "remove needs a ticket id"],
    [{ action: "watch" }, "a ticket id or ids is required"],
    [{ action: "result", ids: [..."123456789"] }, "at most 8 ticket ids per call"],
    [{ action: "reset" }, "unknown action: reset"],
  ] as const) {
    assertEq((await failure(() => run(params))).message, message);
  }
  await withEnv({ PI_OFFLOAD: "off" }, async () => {
    assertEq((await failure(() => run({ action: "list" }))).message,
      "Command offloading is disabled (PI_OFFLOAD=off or piDaemon.offload.enabled=false)");
  });
});

test("offload owners: an ambiguous submit adopts the newest match or refuses", async () => {
  await withEnv({ PI_HOSTED_SESSION: "pi-h" }, async () => {
    const now = Date.now() / 1000;
    const command = "printf local-run";
    const recent = (id: string, age: number, over = {}) =>
      record(id, "running", { command, created: now - age, ...over });
    let listed = lines(recent("t-2", 20), recent("t-3", 10), recent("t-old", 90),
      recent("t-kind", 1, { kind: undefined }), recent("t-cmd", 1, { command: "x" }));
    let code = 7;
    const host = new Host({
      "ticket-submit": () => ({ code, stderr: code === 1 ? "refused" : "" }),
      "ticket-list": () => listed,
    }, process.cwd());
    const bash = () => host.run("bash", { command });
    const adopted = await bash();
    assert(adopted.content[0].text.includes(
      "[pi-daemon] ticket t-3 taken by the daemon; the result is steered in " +
      "automatically.\nBlock with daemon_tasks result t-3 waitSeconds=<seconds>, or keep " +
      "calling commands."), adopted.content[0].text);
    assertEq(adopted.details.toolCompletion.payload.ticket, "t-3");
    assertEq(host.named("ticket-list")[0].join(" "), "ticket-list h");
    listed = {};
    const refused = await bash();
    assert(refused.content[0].text.includes(
      "[pi-daemon submit outcome unknown; NOT re-running locally to avoid " +
      "duplication - check daemon_tasks list to locate the ticket]"),
      refused.content[0].text);
    code = 1;
    assert((await bash()).content[0].text.includes("local-run"),
      "a deterministic refusal runs locally");
  });
});

function openDock(host: Host) {
  initTheme("dark");
  let view: any;
  const closed = host.commands.get("daemon-tasks").handler("", {
    mode: "tui",
    sessionManager: { getSessionFile: () => "/x/abc.jsonl" },
    ui: {
      notify() {},
      custom: (make: any) => new Promise((resolve) => {
        const mount = () => make({ requestRender() {} }, null, {}, resolve);
        view = mount();
        mount(); // pi re-invokes the factory; it must not poll again
      }),
    },
  });
  const rows = (): string[] => view.render(120).map(
    (line: string) => line.replace(/\x1b\[[0-9;]*m/g, ""));
  return { view, closed, rows, text: () => rows().join("\n") };
}

test("offload owners: the dock's rows, input, actions and polling", async () => {
  await withEnv(UNHOSTED, async () => {
    const host = new Host({
      "ticket-list": () => lines(
        record("t-1", "done", { started: 1 }),
        record("t-2", "running", { started: 2 }),
        record("t-9", "done", { started: 9, session: "zzz" })),
      "ticket-wait": () => lines(record("t-2", "cancelled")),
      "ticket-output": output("the-output"),
    });
    const { view, closed, rows, text } = openDock(host);
    assertEq(host.named("ticket-list").length, 1, "one poll for two mounts");
    await waitFor(() => text().includes("t-1"), "the first poll");
    assert(text().includes("\u25cf Session (2)"), text());
    assert(text().indexOf("t-2 ") < text().indexOf("t-1 "), "newest first");
    assert(!text().includes("t-9"), "other sessions start collapsed");

    view.handleInput("\t");
    assert(text().includes("\u25bc Other sessions (1)"), text());
    assert(text().indexOf("t-9 ") > text().indexOf("t-1 "), "others come last");
    const y = rows().findIndex((line) => line.includes("Other sessions"));
    assertEq(view.handleMouse({ type: "press", y }).handled, true);
    assert(!text().includes("t-9"), "the header click collapses it");
    assertEq(view.handleMouse({ type: "press", y: 0 }).handled, false);

    view.handleInput("\r"); // t-2 is selected
    assert(text().includes("loading output..."), text());
    await waitFor(() => text().includes("    the-output"), "the output");
    view.handleInput(" ");
    assert(!text().includes("the-output"), "folded again");
    view.handleInput("\r");
    assert(text().includes("the-output"), "served from the cache");
    assertEq(host.named("ticket-output").length, 2, "fetched once");

    view.handleInput("\x1b[A"); // wraps to t-1, which is finished
    view.handleInput("c");
    await waitFor(() => host.named("ticket-remove").length === 1, "removed");
    assertEq(host.named("ticket-remove")[0][1], "t-1");
    view.handleMouse({ type: "wheel", wheelDelta: 1 }); // wraps to t-2
    view.handleInput("c");
    await waitFor(() => host.named("ticket-wait").length === 1, "cancelled");
    assertEq(host.named("ticket-cancel")[0][1], "t-2");

    const before = host.named("ticket-list").length;
    await waitFor(() => host.named("ticket-list").length > before + 2, "live polling");
    view.handleInput("\x1b");
    await closed;
    await pause(30);
    const after = host.named("ticket-list").length;
    await pause(1200);
    assertEq(host.named("ticket-list").length, after, "Escape stops polling");
  });
});

test("offload owners: the dock's collapsed-only and unreachable views", async () => {
  await withEnv(UNHOSTED, async () => {
    for (const [reply, shown] of [
      [lines(record("t-9", "done", { session: "zzz" })), "\u25b6 Other sessions (1)"],
      [{ code: 4 }, "Daemon unreachable: background service is not running"],
    ] as const) {
      const { view, closed, text } = openDock(new Host({ "ticket-list": () => reply }));
      assert(text().includes("No daemon tickets."), "empty before the first poll");
      await waitFor(() => text().includes(shown), shown);
      view.handleInput("\x1b");
      await closed;
    }
  });
});
