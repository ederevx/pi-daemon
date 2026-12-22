/**
 * pi-daemon — daemon.ts extension tests.
 * RcBackground must own the /bg lifecycle against the injected pi-rc
 * surface: announce/takeover handling, run-state publishing, hosted
 * detach, unhosted handover, and /new+/resume carrying — with zero
 * module-global state and no leaks across instances.
 */

import {
  chmodSync,
  mkdirSync,
  writeFileSync,
  existsSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { test, assert, assertEq, withEnv, withPlatform, waitFor, scratchDir } from "./harness.ts";
import {
  HostedReloadWatcher,
  RcBackground,
  ProcessRunner,
  DaemonSupervisor,
  stateHome,
  reloadSignalDir,
  windowlessCandidates,
  settledAborted,
  default as factory,
} from "../../pi/extensions/daemon.ts";
import { EndpointResolver } from "../../pi/extensions/services/discovery.ts";
import { COMMS_ACK_STATE } from "../../pi/extensions/comms/acknowledgements.ts";
import { COMMS_CURSOR } from "../../pi/extensions/comms/delivery.ts";
import { execProcess, recorded, stub } from "./comms-stub.ts";

/** The control endpoint under this process's environment. */
function endpointPath(platform: string = process.platform): string {
  return new EndpointResolver(process.env, platform).resolve();
}

/** The run identity the daemon gives every hosted child. */
const RUN_ID = "run-1";
const RUN_GENERATION = "gen-1";

/** The environment a hosted session sees, with its run identity. */
const HOSTED_ENV = {
  PI_DAEMON_RUN_ID: RUN_ID,
  PI_DAEMON_RUN_GENERATION: RUN_GENERATION,
};

/** Leave a reload request for this run, as the daemon writes it. */
function writeReloadRequest(
  path: string,
  token: string,
  run: string = RUN_ID,
  generation: string = RUN_GENERATION,
): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ token, run, generation }));
}

interface ExeResult {
  code: number;
  stdout: string;
  stderr: string;
  killed: boolean;
}

/** Records pi-rc invocations; scriptable per call. */
class ExecScript {
  readonly calls: string[][] = [];
  private index = 0;

  constructor(
    private readonly responses: Array<
      Partial<ExeResult> | ((args: string[]) => Partial<ExeResult>)
    >,
  ) {}

  async run(_file: string, args: string[]): Promise<ExeResult> {
    // The Windows launch shape runs the script through the Python
    // interpreter, so the script path leads the args there; normalize
    // to the POSIX shape (the script is the file, the args follow) so
    // tests assert commands uniformly on every platform.
    const logical = /python/i.test(_file) ? args.slice(1) : args;
    this.calls.push(logical);
    const spec = this.responses[Math.min(this.index, this.responses.length - 1)];
    this.index++;
    const r = typeof spec === "function" ? spec(logical) : spec;
    return {
      code: r.code ?? 0,
      stdout: r.stdout ?? "",
      stderr: r.stderr ?? "",
      killed: r.killed ?? false,
    };
  }
}

test("daemon: ProcessRunner prepends the interpreter on win32 only", () => {
  const calls: Array<{ file: string; args: string[] }> = [];
  const exec = async (file: string, args: string[]) => {
    calls.push({ file, args });
    return { code: 0, stdout: "", stderr: "", killed: false };
  };
  const win = new ProcessRunner(exec, "win32", () => "pythonw.exe");
  void win.run("C:/repo/pi/bin/pi-rc", ["state", "a", "b"]);
  assertEq(calls[0].file, "pythonw.exe");
  assertEq(calls[0].args.join(" "), "C:/repo/pi/bin/pi-rc state a b");
  const posix = new ProcessRunner(exec, "linux", () => "pythonw.exe");
  void posix.run("/repo/pi/bin/pi-rc", ["ls"]);
  assertEq(calls[1].file, "/repo/pi/bin/pi-rc");
  assertEq(calls[1].args.join(" "), "ls");
});

test("daemon: layout helpers honor the XDG overrides", async () => {
  const runtime = join(scratchDir(), "layout-runtime");
  const state = join(scratchDir(), "layout-state");
  await withEnv({ XDG_RUNTIME_DIR: runtime, XDG_STATE_HOME: state }, () => {
    assertEq(endpointPath(), join(runtime, "pi-pty-host.sock"));
    assertEq(stateHome(), state);
  });
});

test("daemon: win32 layout mirrors RuntimeLayout", async () => {
  const local = "C:\\Users\\x\\AppData\\Local";
  const temp = "C:\\Temp";
  await withEnv({
    XDG_RUNTIME_DIR: undefined,
    XDG_STATE_HOME: undefined,
    LOCALAPPDATA: local,
    TEMP: temp,
  }, () => {
    assertEq(stateHome("win32"), local);
    assertEq(endpointPath("win32"),
      join(temp, "pi-daemon", "pi-pty-host.sock"));
  });
  await withEnv({
    XDG_STATE_HOME: undefined,
    LOCALAPPDATA: undefined,
    TEMP: undefined,
  }, () => {
    assertEq(stateHome("win32"), homedir());
  });
});

type TestCtx = {
  sessionManager: { getSessionFile: () => string | null };
  ui: { notify: (t: string, k?: string) => void };
  isIdle?: () => boolean;
  shutdown?: () => void;
  shutdownCalled?: boolean;
  waitForIdle?: () => Promise<void>;
};

function ctx(): TestCtx {
  const c: TestCtx = {
    sessionManager: { getSessionFile: () => "/x/conv.jsonl" },
    ui: { notify: () => {} },
    isIdle: () => true,
    waitForIdle: async () => {},
  };
  c.shutdown = () => {
    c.shutdownCalled = true;
  };
  return c;
}

/** Runs fn with a hosted-session env and awaits the body. */
/** Leave one GC reap offer for this run, as the daemon writes it. */
function writeReapRequest(
  path: string,
  requestId: string,
  run: string = RUN_ID,
  generation: string = RUN_GENERATION,
  answers?: string[],
): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({
    id: "pi-gcq", ts: 1, requestId, run, generation,
    ...(answers ? { answers } : {}),
  }));
}

/** The reap command registers its hooks after the session hooks, so its
 *  own listeners are the last of each event; only they are driven here. */
function lastListener(pi: MockPi, event: string) {
  const handlers = pi.handlers.get(event) ?? [];
  return handlers[handlers.length - 1];
}

/** Begin a run a user prompt started, in pi's order: before_agent_start
 *  carries the prompt, then the run starts. */
async function startRun(pi: MockPi): Promise<void> {
  await lastListener(pi, "before_agent_start")?.({
    type: "before_agent_start", messageType: "user", prompt: "work",
  }, undefined);
  await lastListener(pi, "agent_start")?.({}, undefined);
}

/** Deliver the custom message pi was handed, the way pi delivers it: a
 *  message_start for it, then the run it starts. */
async function deliver(pi: MockPi, sent: Record<string, unknown>) {
  await pi.fire("message_start", {
    message: { role: "custom", customType: sent.customType,
      details: sent.details },
  }, undefined);
}

/** The run settles. */
async function settleRun(pi: MockPi): Promise<void> {
  await lastListener(pi, "agent_settled")?.({}, undefined);
}

/** Start a run from a custom message while idle, in pi's order:
 *  before_agent_start carries the message, then the run, its first turn,
 *  pi's tool declaration, and the message itself. */
async function customRun(pi: MockPi, sent: Record<string, unknown>) {
  await lastListener(pi, "before_agent_start")?.({
    type: "before_agent_start", messageType: "custom",
    message: { role: "custom", customType: sent.customType,
      details: sent.details, content: sent.content ?? [],
      display: true, timestamp: 0 },
  }, undefined);
  await lastListener(pi, "agent_start")?.({}, undefined);
  await lastListener(pi, "turn_start")?.({ turnIndex: 0 }, undefined);
  await pi.fire("message_start", { message: { role: "system" } }, undefined);
  await deliver(pi, sent);
}

/** Begin the courtesy turn an offer raised. */
async function answerTurn(pi: MockPi): Promise<void> {
  const sent = pi.sentMessages[pi.sentMessages.length - 1];
  assert(sent !== undefined, "the offer was surfaced as a message");
  await customRun(pi, sent);
}

async function hosted(session: string, fn: () => Promise<void>): Promise<void> {
  // Point the endpoint at a scratch path so the handover hold never
  // reaches a real daemon running on the test host.
  await withEnv(
    {
      PI_HOSTED_SESSION: session,
      PI_HOSTED: session ? "1" : "",
      // A hosted shell inherits the daemon's own state root, which the
      // signal watcher prefers over the legacy path these tests write.
      PI_DAEMON_STATE_DIR: undefined,
      HOME: "/home/x",
      XDG_RUNTIME_DIR: join(scratchDir(), "runtime"),
    },
    fn,
  );
}

test("daemon: announce records the session file and follows a busy handoff", async () => {
  await hosted("pi-test1", async () => {
    const exe = new ExecScript([{ code: 0, stdout: "handoff other\tbusy\n" }]);
    const app = new RcBackground(exe.run.bind(exe));
    const c = ctx();
    await app.announce(c);
    assertEq(exe.calls.length, 1);
    assertEq(exe.calls[0][0], "announce");
    assertEq(exe.calls[0][1], "test1");
    assertEq(exe.calls[0][2], "/x/conv.jsonl");
    assertEq(exe.calls[0][3], "--takeover");
    assertEq(c.shutdownCalled, true, "duplicate yields to the busy holder");
  });
});

test("daemon: announce warns (no shutdown) when unavailable", async () => {
  await hosted("pi-test1", async () => {
    const exe = new ExecScript([{ code: 0, stdout: "handoff other\tidle\n" }]);
    const app = new RcBackground(exe.run.bind(exe));
    const c = ctx();
    c.shutdown = undefined;
    await app.announce(c);
    assertEq(c.shutdownCalled, undefined);
    assertEq(exe.calls.length, 1);
  });
});

test("daemon: announce absorbs idle holders and skips repeats", async () => {
  await hosted("pi-test1", async () => {
    const exe = new ExecScript([{ code: 0, stdout: "took-over\tpi-idle1\n" }]);
    const app = new RcBackground(exe.run.bind(exe));
    await app.announce(ctx());
    await app.announce(ctx()); // already announced: no second exec
    assertEq(exe.calls.length, 1, "duplicate announce skipped");
  });
});

test("daemon: no-op outside hosting", async () => {
  await hosted("", async () => {
    const exe = new ExecScript([{ code: 0, stdout: "" }]);
    const app = new RcBackground(exe.run.bind(exe));
    await app.announce(ctx());
    await app.setState("busy", ctx());
    await app.detach(ctx());
    assertEq(exe.calls.length, 0, "no pi-rc calls without a hosted session");
  });
});

test("daemon: setState publishes busy/idle for the hosted session", async () => {
  await hosted("pi-test2", async () => {
    const exe = new ExecScript([{ code: 0 }, { code: 0 }]);
    const app = new RcBackground(exe.run.bind(exe));
    await app.setState("busy", ctx());
    await app.setState("idle", ctx());
    assertEq(exe.calls[0][0], "state");
    assertEq(exe.calls[0][1], "test2");
    assertEq(exe.calls[0][2], "busy");
    assertEq(exe.calls[1][2], "idle");
  });
});

test("daemon: hosted /bg detaches through the daemon bridge", async () => {
  await hosted("pi-test3", async () => {
    const exe = new ExecScript([{ code: 0, stdout: "" }]);
    const app = new RcBackground(exe.run.bind(exe));
    await app.background(ctx());
    assertEq(exe.calls[0][0], "detach");
    assertEq(exe.calls[0][1], "test3");
  });
});

test("daemon: unhosted /bg hands over and exits after settle", async () => {
  await hosted("", async () => {
    const exe = new ExecScript([
      { code: 0, stdout: "target:pi-basedir" },
      { code: 0, stdout: "hosted" },
    ]);
    const app = new RcBackground(exe.run.bind(exe));
    const c = ctx();
    await app.background(c);
    assertEq(exe.calls.length, 2);
    assertEq(exe.calls[0][0], "handover");
    assertEq(exe.calls[0][3], "--check");
    assertEq(exe.calls[1][0], "handover");
    assertEq(exe.calls[1][3], "--after-exit");
    assertEq(c.shutdownCalled, true, "graceful shutdown after handover");
  });
});

test("daemon: unhosted /bg stays up when handover is unavailable", async () => {
  await hosted("", async () => {
    const exe = new ExecScript([{ code: 4, stdout: "", stderr: "unreachable" }]);
    const app = new RcBackground(exe.run.bind(exe));
    const c = ctx();
    await app.background(c);
    assertEq(c.shutdownCalled, undefined, "never shuts down without a verdict");
  });
});

test("daemon: ephemeral sessions cannot be handed over", async () => {
  await hosted("", async () => {
    const exe = new ExecScript([]);
    const app = new RcBackground(exe.run.bind(exe));
    const c = ctx();
    c.sessionManager = { getSessionFile: () => null };
    await app.background(c);
    assertEq(exe.calls.length, 0);
  });
});

test("daemon: /new and /resume are carried, never aborted", async () => {
  await hosted("pi-test4", async () => {
    const exe = new ExecScript([{ code: 0, stdout: "" }, { code: 0, stdout: "" }]);
    const app = new RcBackground(exe.run.bind(exe));
    assertEq(
      JSON.stringify(await app.beforeSwitch({ reason: "new" }, ctx())),
      JSON.stringify({ cancel: true }),
    );
    assertEq(exe.calls[0][0], "carry");
    const c = ctx();
    c.sessionManager.getSessionFile = () => "/x/old.jsonl";
    assertEq(
      JSON.stringify(
        await app.beforeSwitch({ reason: "resume", targetSessionFile: "/x/other.jsonl" }, c),
      ),
      JSON.stringify({ cancel: true }),
    );
    assertEq(exe.calls[1][0], "resume");
    assertEq(await app.beforeSwitch({ reason: "fork" }, ctx()), undefined);
    assertEq(exe.calls.length, 2, "unrelated switches untouched");
  });
});

test("daemon: /daemon-purge purges and parses pi-rc's report", async () => {
  const exe = new ExecScript([{
    code: 0,
    stdout: "purged\tpi-a\npurged\tpi-b\npi-daemon: purged 2 idle session(s)\n",
  }]);
  const app = new RcBackground(exe.run.bind(exe));
  const purged = await app.purgeIdleSessions();
  assertEq(exe.calls[0][0], "daemon-purge");
  assertEq(purged.join(","), "pi-a,pi-b", "purged names parsed from report");
});

test("daemon: purge failure surfaces pi-rc's message", async () => {
  const exe = new ExecScript([{ code: 1, stderr: "daemon unreachable" }]);
  const app = new RcBackground(exe.run.bind(exe));
  let message = "";
  try {
    await app.purgeIdleSessions();
  } catch (err) {
    message = err instanceof Error ? err.message : String(err);
  }
  assert(message.includes("daemon unreachable"), message);
});

test("daemon: a settled run is aborted only when pi recorded the abort", () => {
  const ctx = (entries: unknown[]) => ({
    sessionManager: { getBranch: () => entries },
  });
  const assistant = (stopReason: string) =>
    ({ type: "message", message: { role: "assistant", stopReason } });
  // The last assistant message is the run that just settled: an earlier
  // turn that was interrupted says nothing about this one.
  assertEq(settledAborted(ctx([
    assistant("aborted"),
    { type: "message", message: { role: "user" } },
    assistant("stop"),
  ])), false, "the last run finished");
  assertEq(settledAborted(ctx([
    assistant("stop"),
    { type: "message", message: { role: "user" } },
    assistant("aborted"),
  ])), true, "the last run was interrupted");
  // No payload, no evidence, no abort: never invent one.
  assertEq(settledAborted(undefined), false, "no ctx");
  assertEq(settledAborted({}), false, "no session manager");
  assertEq(settledAborted(ctx([])), false, "an empty branch");
  assertEq(settledAborted({
    sessionManager: { getBranch: () => { throw new Error("torn"); } },
  }), false, "an unreadable branch");
});

test("daemon: factory wires the command and events", async () => {
  const pi = new MockPi();
  factory(pi as never);
  assert(pi.commands.has("bg"), "/bg registered");
  assert(pi.commands.has("daemon-reload"), "reload command registered");
  assert(pi.commands.has("daemon-settings"),
    "daemon-settings command registered");
  assert(pi.commands.has("daemon-purge"),
    "daemon-purge command registered");
  assert(pi.tools.has("daemon_gc_reap"), "gc reap tool registered");
  const blocked = await pi.fire("tool_call",
    { toolName: "bash", input: { command: "pi-comms wait" } }, undefined);
  assertEq(blocked?.block, true, "comms wait in the shell is refused");
  assert(String(blocked?.reason).includes("comms_session_wait"),
    "and names the session wait tool");
  assertEq(pi.onCalls.get("session_start") ?? 0, 5,
    "five session_start listeners");
  assertEq(pi.onCalls.get("session_shutdown") ?? 0, 4);
  // One holds the gate, one belongs to the reap command: an offer is only
  // bound by the turn it raised.
  assertEq(pi.onCalls.get("before_agent_start") ?? 0, 3);
  // Only a settled run publishes idle: agent_end fires before retries,
  // compaction recovery and queued follow-ups have finished.
  assertEq(pi.onCalls.get("agent_end") ?? 0, 0);
  // One settles the run for publishing, one ends the turn a reap offer
  // stood for.
  assertEq(pi.onCalls.get("agent_settled") ?? 0, 2);
  assertEq(pi.onCalls.get("session_before_switch") ?? 0, 1);
});

test("daemon: daemon_gc_reap declares its own gate escape", () => {
  const pi = new MockPi();
  factory(pi as never);
  const annotations = pi.tools.get("daemon_gc_reap").annotations;
  assertEq(annotations?.readOnlyHint, false, "reaping is not read-only");
  assertEq(annotations?.piGateEscape?.version, 1);
  assertEq(JSON.stringify(annotations?.piGateEscape?.admits),
    JSON.stringify(["daemon_gc_reap"]), "it admits only itself");
});

/** The arguments the daemon asked the state script to run with: Windows
 *  leads them with the interpreter's script path (see ProcessRunner). */
function stateCommand(args: string[]): string[] {
  return process.platform === "win32" ? args.slice(1) : args;
}

test("daemon: session_tree re-attaches the gate to the branch it lands on", async () => {
  const pi = new MockPi();
  factory(pi as never);
  const owed = [{
    type: "custom", customType: COMMS_ACK_STATE,
    data: {
      messageId: "m1", toAgentId: "pi-test", toNodeId: "n1",
      from: { agentId: "ann" }, kind: "message", sequence: 1,
      acknowledged: false, presented: true,
    },
  }];
  const branch = { entries: [] as Array<Record<string, unknown>> };
  const ctx = {
    sessionManager: {
      getEntries: () => branch.entries,
      getBranch: () => branch.entries,
    },
    ui: { notify: () => {} },
  };
  await withEnv({ XDG_STATE_HOME: scratchDir() }, async () => {
    try {
      for (const handler of pi.sessionStarters) {
        try {
          await handler({ reason: "startup" }, ctx);
        } catch {
          continue;
        }
      }
      assertEq(await pi.fire("tool_call", { toolName: "bash" }, ctx), undefined,
        "a branch owing nothing admits ordinary work");

      // The switch lands on a branch that still owes an acknowledgement: the
      // ledger rebuilds from the branch it landed on, not from the one it left.
      branch.entries = owed;
      await pi.fire("session_tree", { reason: "tree" }, ctx);
      const blocked = await pi.fire("tool_call", { toolName: "bash" }, ctx);
      assertEq(blocked?.block, true,
        "the landed branch's obligation is owed again");
      assert(String(blocked?.reason).includes("owed: m1"),
        "and the refusal names the id that branch holds");

      branch.entries = [];
      await pi.fire("session_tree", { reason: "tree" }, ctx);
      assertEq(await pi.fire("tool_call", { toolName: "bash" }, ctx), undefined,
        "switching away releases work again");
    } finally {
      for (const handler of pi.shutdownHandlers) {
        await handler({ reason: "quit" });
      }
    }
  });
});

test("daemon: a tree switch aborts the hold the branch it left was waiting on", async () => {
  const log = join(scratchDir(), "tree-switch-wait.log");
  const gate = join(scratchDir(), "tree-switch-gate");
  writeFileSync(gate, "");
  // A declared hold the CLI parses as an integer: an undefined one reaches
  // it as `--timeout-ms=undefined` and stops the receiver for good.
  const agentDir = join(scratchDir(), "tree-switch-agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
    piDaemon: {
      comms: { holdSeconds: 45 },
    },
  }) + "\n");
  const env = {
    XDG_STATE_HOME: scratchDir(),
    PI_CODING_AGENT_DIR: agentDir,
    PI_COMMS_AGENT_ID: "pi-test",
    PI_COMMS_BIN: stub(),
    STUB_LOG: log,
    STUB_STATE: join(scratchDir(), "tree-switch-state.json"),
    // The first hold never answers on its own: the gate keeps that one call
    // in flight until the switch is what ends it.
    STUB_GATE: gate,
    STUB_GATE_ON: "wait",
    STUB_ANSWERS: JSON.stringify({
      wait: [{
        stdout: { status: "timed-out", messages: [], cursor: { sequence: 4 } },
      }],
    }),
  };
  await withEnv(env, async () => {
    class ReceiverPi extends MockPi {
      override async exec(
        file: string,
        args: string[],
        options: Parameters<typeof execProcess>[2] = {},
      ): Promise<ExeResult> {
        if (file === env.PI_COMMS_BIN || args[0] === env.PI_COMMS_BIN) {
          return execProcess(file, args, options);
        }
        return super.exec(file, args);
      }
    }
    const pi = new ReceiverPi();
    factory(pi as never);
    const branch = { entries: [] as Array<Record<string, unknown>> };
    const ctx = {
      sessionManager: {
        getEntries: () => branch.entries,
        getBranch: () => branch.entries,
      },
      ui: { notify: () => {} },
    };
    try {
      for (const handler of pi.sessionStarters) {
        try {
          await handler({ reason: "startup" }, ctx);
        } catch {
          continue;
        }
      }
      // The receiver took the mailbox; its argv is on record and the gate
      // holds that call, so the answer 4 is still to come from a branch this
      // session is about to leave.
      await waitFor(() => recorded(log).some((line) => line[4] === "wait"),
        "the receiver is holding the mailbox", 10000);

      // The branch landed on has read up to 2. The stale hold must not answer
      // for it, and the listener must not mistake its running child for one
      // that belongs here: only a stop and a fresh start can produce the
      // second argv below.
      branch.entries = [{
        type: "custom", customType: COMMS_CURSOR,
        data: { mailbox: "@pi-test", sequence: 2 },
      }];
      await pi.fire("session_tree", { reason: "tree" }, ctx);
      await waitFor(
        () => recorded(log).filter((line) => line[4] === "wait").length >= 2,
        "the landed branch opens its own hold", 10000);
      const holds = recorded(log).filter((line) => line[4] === "wait");
      assertEq(holds.length, 2,
        "the switch stopped the hold it left and started exactly one more");
      assert(holds[0].every((arg) => arg !== "--after=2"),
        "the hold it left had read nothing on this branch");
      assert(holds[1].includes("--after=2"),
        "the landed branch resumes its own cursor");
      assert(holds[1].includes("--agent") && holds[1].includes("pi-test"),
        "and it holds this session's own mailbox");
      assert(holds.every((args) => args.includes("--timeout-ms=45000")),
        "both holds ask for the configured duration in milliseconds");
    } finally {
      try {
        for (const handler of pi.shutdownHandlers) {
          await handler({ reason: "quit" });
        }
      } finally {
        rmSync(gate, { force: true });
      }
    }
  });
});

class MockPi {
  readonly commands = new Map<string, unknown>();
  readonly tools = new Map<string, any>();
  readonly onCalls = new Map<string, number>();
  /** Every handler by event name, in registration order, so a test can
   *  dispatch through the chain the way pi does. */
  readonly handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  readonly sessionStarters: Array<(event: any, ctx?: any) => Promise<void>> = [];
  readonly shutdownHandlers: Array<(event: any) => Promise<void>> = [];
  readonly agentStarters:
    Array<(event: any, ctx: any) => Promise<void>> = [];
  readonly beforeSwitchHandlers:
    Array<(event: any, ctx: any) => Promise<any>> = [];
  readonly messages: string[] = [];
  readonly messageOptions: Array<Record<string, unknown>> = [];
  readonly execCalls: Array<{ file: string; args: string[] }> = [];
  /** The active branch's custom entries, appended the way pi records them. */
  readonly entries: Array<Record<string, unknown>> = [];
  appendEntry(customType: string, data: unknown): void {
    this.entries.push({ type: "custom", customType, data });
  }
  on(name: string, handler: any): void {
    this.onCalls.set(name, (this.onCalls.get(name) ?? 0) + 1);
    const list = this.handlers.get(name) ?? [];
    list.push(handler);
    this.handlers.set(name, list);
    if (name === "session_start") this.sessionStarters.push(handler);
    if (name === "session_shutdown") this.shutdownHandlers.push(handler);
    if (name === "agent_start") this.agentStarters.push(handler);
    if (name === "session_before_switch") {
      this.beforeSwitchHandlers.push(handler);
    }
  }
  registerCommand(name: string, def: unknown): void {
    this.commands.set(name, def);
  }
  /** pi dispatches an event through every handler in order and stops at the
   *  first one that blocks; the session context travels with each call. */
  async fire(name: string, event: any, ctx: any): Promise<any> {
    let answer: any;
    for (const handler of this.handlers.get(name) ?? []) {
      const returned = await handler(event, ctx);
      if (returned === undefined || returned === null) continue;
      answer = returned;
      if (returned.block) return returned;
    }
    return answer;
  }
  registerTool(def: any): void {
    this.tools.set(def.name, def);
  }
  private sessionName?: string;
  getSessionName(): string | undefined {
    return this.sessionName;
  }
  setSessionName(name: string): void {
    this.sessionName = name.replace(/\s+/g, " ").trim() || undefined;
  }
  async exec(file: string, args: string[]): Promise<ExeResult> {
    this.execCalls.push({ file, args });
    return { code: 0, stdout: "", stderr: "", killed: false };
  }
  async sendUserMessage(
    text: string,
    options?: Record<string, unknown>,
  ): Promise<void> {
    this.messages.push(text);
    this.messageOptions.push(options ?? {});
  }
  /** Every custom message pi was asked to send, whole, so a test can hand
   *  the delivered message back the way pi does. */
  readonly sentMessages: Array<Record<string, unknown>> = [];
  async sendMessage(
    message: { customType?: string; content?: unknown; display?: boolean;
      details?: unknown },
    options?: Record<string, unknown>,
  ): Promise<void> {
    // pi takes an object here, and a string would reach the model as an
    // empty turn: the mock refuses one the way pi's own typings do.
    if (typeof message !== "object" || message === null
        || typeof message.content !== "string") {
      throw new Error("sendMessage takes {customType, content}");
    }
    this.messages.push(message.content as string);
    this.messageOptions.push(options ?? {});
    this.sentMessages.push(message);
  }
}

test("daemon: /comms-release opens the acknowledgement gate from the keyboard", async () => {
  const pi = new MockPi();
  factory(pi as never);
  const notes: Array<{ text: string; kind?: string }> = [];
  const ctx = {
    sessionManager: {
      getEntries: () => { throw new Error("no branch"); },
      getBranch: () => { throw new Error("no branch"); },
    },
    ui: { notify: (text: string, kind?: string) => notes.push({ text, kind }) },
  };
  await withEnv({ XDG_STATE_HOME: scratchDir() }, async () => {
    try {
      // The comms attach is one of several session_start listeners. The one
      // that owns the gate is found by its effect, never by its position:
      // with an unreadable branch it blocks an ordinary tool.
      let armed = false;
      for (const handler of pi.sessionStarters) {
        try {
          await handler({ reason: "startup" }, ctx);
        } catch {
          continue; // a listener that needs a hosted run is not this one
        }
        const verdict = await pi.fire("tool_call", { toolName: "bash" }, ctx);
        if (verdict?.block) {
          assert(String(verdict.reason).includes("/comms-release"),
            "the refused tool names the keyboard escape");
          armed = true;
          break;
        }
      }
      assert(armed, "an unreadable branch keeps the gate closed");
      const command = pi.commands.get("comms-release") as
        { handler: (args: string, ctx: unknown) => Promise<void> };
      await command.handler("", ctx);
      assertEq(await pi.fire("tool_call", { toolName: "bash" }, ctx), undefined,
        "the operator's release admits ordinary work");
      assert(notes.some((note) => note.text.includes("could not be read")
        && note.kind === "warning"),
        "and the warning says what it could not read");
    } finally {
      for (const handler of pi.shutdownHandlers) {
        await handler({ reason: "quit" });
      }
    }
  });
});

test("daemon: auto /reload is silent and never messages the agent", async () => {
  const pi = new MockPi();
  factory(pi as never);
  // the auto-reload handler is the last session_start listener registered
  const reloadHandler = pi.sessionStarters[pi.sessionStarters.length - 1];
  await withEnv({ XDG_STATE_HOME: scratchDir() }, async () => {
    const diffPath = join(scratchDir(), "pi-pty-host", "extensions-diff.json");
    mkdirSync(join(scratchDir(), "pi-pty-host"), { recursive: true });
    writeFileSync(diffPath, JSON.stringify({ added: ["a.ts"], changed: ["b.ts"] }));
    // the daemon stamped a diff and typed /reload: the reload happens
    await reloadHandler({ reason: "reload" });
    // ...but no "Extensions updated" message is injected into the agent
    assertEq(pi.messages.length, 0, "auto reload must not message the agent");
    assert(!existsSync(diffPath), "diff stamp consumed silently");
  });
  // a manual /reload without a stamp is equally silent
  await withEnv({ XDG_STATE_HOME: scratchDir() }, async () => {
    await reloadHandler({ reason: "reload" });
    assertEq(pi.messages.length, 0, "no stamp, still no message");
  });
});

test("daemon: reload signal queues the command once and reloads", async () => {
  const state = join(scratchDir(), "signal-state");
  await hosted("pi-sigtest", async () => {
    await withEnv({ XDG_STATE_HOME: state, ...HOSTED_ENV }, async () => {
      const pi = new MockPi();
      factory(pi as never);
      // session_start listeners: [watcher start, announce, silent reload]
      await pi.sessionStarters[0]({ reason: "startup" });
      const dir = join(state, "pi-pty-host", "extensions-reload", "pi-sigtest");
      const sig = join(dir, "round-1.json");
      // the daemon wrote a fresh round, one file per round
      writeReloadRequest(sig, "round-1");
      await waitFor(() => pi.messages.length === 1, "queued reload command");
      assertEq(pi.messages[0], "/daemon-reload --signal round-1",
        "the queued command carries its round");
      // expandPromptTemplates is what dispatches the command: a bare
      // slash message would be submitted as a plain user prompt
      assertEq(pi.messageOptions[0].expandPromptTemplates, true);
      assertEq(pi.messageOptions[0].deliverAs, "followUp");
      assert(existsSync(sig), "file stays until the command consumes it");
      // command handler consumes exactly that round and reloads
      let reloaded = 0;
      const c = ctx() as never as { reload: () => Promise<void> };
      c.reload = async () => {
        reloaded++;
      };
      const cmd = pi.commands.get("daemon-reload") as {
        handler: (args: unknown[], ctx: unknown) => Promise<void>;
      };
      await cmd.handler(["--signal", "round-1"], c);
      assertEq(reloaded, 1, "ctx.reload ran");
      assert(!existsSync(sig), "request consumed (the daemon's ack)");
      // one-shot per round: the same round never fires twice
      await cmd.handler(["--signal", "round-1"], c);
      assertEq(reloaded, 1, "a consumed round is inert");
      // a stale repeat of an already consumed round is not even queued
      writeReloadRequest(sig, "round-1");
      await new Promise((resolve) => setTimeout(resolve, 200));
      assertEq(pi.messages.length, 1, "stale request is not even queued");
      // a genuinely fresh round queues a command carrying it
      writeReloadRequest(join(dir, "round-2.json"), "round-2");
      await waitFor(() => pi.messages.length === 2, "fresh round re-queued");
      assertEq(pi.messages[1], "/daemon-reload --signal round-2");
      await cmd.handler(["--signal", "round-2"], c);
      assertEq(reloaded, 2, "fresh round fires once");
      assert(!existsSync(join(dir, "round-2.json")), "second round consumed");
      // release the watcher so the test run's event loop can exit
      await pi.shutdownHandlers[0]({ reason: "quit" });
    });
  });
});

test("daemon: a round left across a reload is picked up on re-arm", async () => {
  const state = join(scratchDir(), "signal-rearm");
  await hosted("pi-sigrearm", async () => {
    await withEnv({ XDG_STATE_HOME: state, ...HOSTED_ENV }, async () => {
      const pi = new MockPi();
      factory(pi as never);
      await pi.sessionStarters[0]({ reason: "startup" });
      const dir = join(state, "pi-pty-host", "extensions-reload",
        "pi-sigrearm");
      // the runtime is torn down before the queued command ran: the round
      // stays on disk, so it must still be answered by the next runtime
      await pi.shutdownHandlers[0]({ reason: "reload" });
      writeReloadRequest(join(dir, "round-lost.json"), "round-lost");
      await pi.sessionStarters[0]({ reason: "reload" });
      await waitFor(() => pi.messages.length === 1, "lost round re-queued");
      assertEq(pi.messages[0], "/daemon-reload --signal round-lost");
      await pi.shutdownHandlers[0]({ reason: "quit" });
    });
  });
});

test("daemon: a request for another run is never answered", async () => {
  const state = join(scratchDir(), "signal-successor");
  await hosted("pi-sigsucc", async () => {
    await withEnv({ XDG_STATE_HOME: state, ...HOSTED_ENV }, async () => {
      const pi = new MockPi();
      factory(pi as never);
      await pi.sessionStarters[0]({ reason: "startup" });
      const dir = join(state, "pi-pty-host", "extensions-reload",
        "pi-sigsucc");
      // the predecessor's round is still on disk when this run starts
      const foreign = join(dir, "round-prev.json");
      writeReloadRequest(foreign, "round-prev", "run-0", "gen-0");
      await new Promise((resolve) => setTimeout(resolve, 150));
      assertEq(pi.messages.length, 0, "a predecessor's round is left alone");
      assert(existsSync(foreign), "left for the daemon to claim");
      // this run's own request is the one answered
      writeReloadRequest(join(dir, "round-own.json"), "round-own");
      await waitFor(() => pi.messages.length === 1, "own round queued");
      assertEq(pi.messages[0], "/daemon-reload --signal round-own");
      await pi.shutdownHandlers[0]({ reason: "quit" });
    });
  });
});

test("daemon: a removal that fails is not an acknowledgement", async () => {
  if (process.platform === "win32" || process.getuid?.() === 0) return;
  const dir = join(scratchDir(), "consume-retry");
  const queued: string[] = [];
  const watcher = new HostedReloadWatcher(dir, (token) => queued.push(token),
    RUN_ID, RUN_GENERATION);
  const request = join(dir, "round-1.json");
  writeReloadRequest(request, "round-1");
  watcher.start();
  await waitFor(() => queued.length === 1, "queued once");
  chmodSync(dir, 0o500);
  try {
    assertEq(watcher.consume("round-1"), false,
      "a removal that failed is not an acknowledgement");
    assert(existsSync(request), "the request stays for a later attempt");
  } finally {
    chmodSync(dir, 0o700);
  }
  // a later event retries it: the round was never marked consumed
  await waitFor(
    () => queued.filter((token) => token === "round-1").length >= 2,
    "the failed round is answered on a later peek");
  watcher.stop();
});

test("daemon: unconsumed token (daemon fallback) never double-reloads", async () => {
  const state = join(scratchDir(), "signal-fallback");
  await hosted("pi-sigfall", async () => {
    await withEnv({ XDG_STATE_HOME: state, ...HOSTED_ENV }, async () => {
      const pi = new MockPi();
      factory(pi as never);
      await pi.sessionStarters[0]({ reason: "startup" });
      const sig = join(state, "pi-pty-host", "extensions-reload",
        "pi-sigfall", "round-2.json");
      writeReloadRequest(sig, "round-2");
      await waitFor(() => pi.messages.length === 1, "queued reload command");
      // the daemon timed out: it claimed the request and typed /reload
      rmSync(sig, { force: true });
      let reloaded = 0;
      const c = ctx() as never as { reload: () => Promise<void> };
      c.reload = async () => {
        reloaded++;
      };
      const cmd = pi.commands.get("daemon-reload") as {
        handler: (args: unknown[], ctx: unknown) => Promise<void>;
      };
      await cmd.handler(["--signal", "round-2"], c);
      assertEq(reloaded, 0, "typed fallback wins, no second reload");
      // an expired signal is inert, never the manual restart path
      assertEq(pi.execCalls.length, 0, "no service restart was attempted");
      await pi.shutdownHandlers[0]({ reason: "quit" });
    });
  });
});

test("daemon: session start auto-starts the service and says so", async () => withPlatform("linux", async () => {
  const state = join(scratchDir(), "autostart");
  await hosted("pi-autostart", async () => {
    await withEnv({ XDG_STATE_HOME: state, ...HOSTED_ENV }, async () => {
      const exe = new ExecScript([
        (args: string[]) => {
          if (args[0] === "--user" && args[1] === "is-active") {
            return { code: 3, stdout: "inactive\n" };
          }
          if (args[0] === "--user" && args[1] === "list-unit-files") {
            return { code: 0, stdout: "pi-daemon.service enabled enabled\n" };
          }
          return { code: 0 };
        },
      ]);
      class AutoPi extends MockPi {
        override async exec(file: string, args: string[]): Promise<ExeResult> {
          return exe.run(file, args);
        }
      }
      const pi = new AutoPi();
      factory(pi as never);
      const notes: Array<[string, string?]> = [];
      const c = ctx() as never as {
        reload: () => Promise<void>;
        ui: { notify: (t: string, k?: string) => void };
      };
      c.ui = { notify: (t: string, k?: string) => { notes.push([t, k ?? ""]); } };
      // The ensureDaemon handler is the fourth session_start listener
      // (the reload watcher arms first, the finish query watcher
      // second, the agent-comms receiver third).
      await pi.sessionStarters[3]({ reason: "startup" }, c);
      assert(exe.calls.some((a) => a[1] === "start"),
        "a dead unit is started at session start");
      assertEq(notes.length, 1, "the user is told once");
      assertEq(notes[0][1], "info");
      await pi.shutdownHandlers[0]({ reason: "quit" });
    });
  });
}));

test("daemon: session_shutdown stops the watcher (no leaked watchers)", async () => {
  const state = join(scratchDir(), "signal-shutdown");
  await hosted("pi-sigstop", async () => {
    await withEnv({ XDG_STATE_HOME: state, ...HOSTED_ENV }, async () => {
      const pi = new MockPi();
      factory(pi as never);
      await pi.sessionStarters[0]({ reason: "startup" });
      // the factory's session_shutdown handlers tear the watchers down
      assertEq(pi.shutdownHandlers.length, 4);
      await pi.shutdownHandlers[0]({ reason: "reload" });
      const sig = join(state, "pi-pty-host", "extensions-reload",
        "pi-sigstop", "round-3.json");
      writeReloadRequest(sig, "round-3");
      await new Promise((resolve) => setTimeout(resolve, 200));
      assertEq(pi.messages.length, 0, "no watcher left after shutdown");
    });
  });
});

test("daemon: gc reap request steers the agent once per request", async () => {
  const state = join(scratchDir(), "gc-reap-state");
  await hosted("pi-gcq", async () => {
    await withEnv({ XDG_STATE_HOME: state, ...HOSTED_ENV }, async () => {
      const pi = new MockPi();
      factory(pi as never);
      // session_start listeners: [reload watcher, gc reap watcher]
      await pi.sessionStarters[1]({ reason: "startup" });
      const dir = join(state, "pi-pty-host", "reap-offers");
      const sig = join(dir, "pi-gcq.json");
      writeReapRequest(sig, "req-1");
      await waitFor(() => pi.messages.length === 1, "request surfaced");
      assertEq(pi.messageOptions[0].triggerTurn, true);
      assertEq(pi.messageOptions[0].deliverAs, "steer");
      assert(pi.messages[0].includes("daemon_gc_reap"),
        "the request names the tool to call");
      assert(pi.messages[0].includes(sig),
        "the request names the file");
      assert(pi.messages[0].includes("directly as your first tool call"),
        "the offer asks for an immediate answer");
      // Re-arming the same watcher never re-asks one offer.
      await pi.sessionStarters[1]({ reason: "startup" });
      await new Promise((resolve) => setTimeout(resolve, 150));
      assertEq(pi.messages.length, 1, "an open offer is not re-asked");
      // A new offer (fresh requestId) asks again.
      writeReapRequest(sig, "req-2");
      await waitFor(() => pi.messages.length === 2, "new offer re-asked");
      // session_shutdown stops the watcher: later offers never fire.
      await pi.shutdownHandlers[1]({ reason: "quit" });
      writeReapRequest(sig, "req-3");
      await new Promise((resolve) => setTimeout(resolve, 150));
      assertEq(pi.messages.length, 2, "no watcher left after shutdown");
    });
  });
});

test("daemon: a reap offer for another run is ignored", async () => {
  const state = join(scratchDir(), "gc-reap-foreign");
  await hosted("pi-gcforeign", async () => {
    await withEnv({ XDG_STATE_HOME: state, ...HOSTED_ENV }, async () => {
      const pi = new MockPi();
      factory(pi as never);
      await pi.sessionStarters[1]({ reason: "startup" });
      const sig = join(state, "pi-pty-host", "reap-offers", "pi-gcforeign.json");
      writeReapRequest(sig, "req-x", "another-run", RUN_GENERATION);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assertEq(pi.messages.length, 0, "a successor must not answer it");
      await pi.shutdownHandlers[1]({ reason: "quit" });
    });
  });
});

test("daemon: a canceled hosted switch keeps the gc reap watcher", async () => {
  const state = join(scratchDir(), "gc-reap-switch");
  await hosted("pi-gcsw", async () => {
    await withEnv({ XDG_STATE_HOME: state, ...HOSTED_ENV }, async () => {
      const pi = new MockPi();
      factory(pi as never);
      // session_start listeners: [reload watcher, gc reap watcher]
      await pi.sessionStarters[1]({ reason: "startup" });
      const dir = join(state, "pi-pty-host", "reap-offers");
      const sig = join(dir, "pi-gcsw.json");
      writeReapRequest(sig, "sw-1");
      await waitFor(() => pi.messages.length === 1, "request surfaced");
      // A hosted /resume (or /new) is canceled, not performed: canceling
      // it must not tear the reap watcher down, or a session that stays
      // alive headless is never re-asked.
      assert(pi.beforeSwitchHandlers.length > 0,
        "a switch handler is registered");
      for (const handler of pi.beforeSwitchHandlers) {
        const result = await handler({ reason: "resume" }, undefined);
        assertEq(result?.cancel, true, "hosted switch canceled");
      }
      writeReapRequest(sig, "sw-2");
      await waitFor(() => pi.messages.length === 2,
        "watcher still steers after a canceled switch");
      // release the watcher so the test run's event loop can exit
      await pi.shutdownHandlers[1]({ reason: "quit" });
    });
  });
});

test("daemon: daemon_gc_reap acknowledges and shuts the session down", async () => {
  const state = join(scratchDir(), "gc-reap-tool");
  await hosted("pi-gctool", async () => {
    await withEnv({ XDG_STATE_HOME: state, ...HOSTED_ENV }, async () => {
      const pi = new MockPi();
      factory(pi as never);
      await pi.sessionStarters[1]({ reason: "startup" });
      const sig = join(state, "pi-pty-host", "reap-offers", "pi-gctool.json");
      writeReapRequest(sig, "tool-1");
      await waitFor(() => pi.messages.length === 1, "offer surfaced");
      await answerTurn(pi);
      const tool = pi.tools.get("daemon_gc_reap");
      assert(tool !== undefined, "gc reap tool registered");
      const c = ctx();
      await tool.execute("call-1", {}, undefined, undefined, c as never);
      assertEq(c.shutdownCalled, true, "tool shuts the session down");
      const ack = pi.execCalls.find((call) =>
        call.args.includes("gc-reap-ack"));
      assert(ack !== undefined, "tool answered the daemon's offer");
      assertEq(ack.args[ack.args.length - 2], "gctool",
        "ack uses the short hosted session name");
      assertEq(ack.args[ack.args.length - 1], "tool-1",
        "ack echoes the offer id");
    });
  });
});

test("daemon: daemon_gc_reap names a promptless session before acknowledging", async () => {
  const state = join(scratchDir(), "gc-reap-name");
  await hosted("pi-gcname", async () => {
    await withEnv({ XDG_STATE_HOME: state, ...HOSTED_ENV }, async () => {
      const pi = new MockPi();
      factory(pi as never);
      await pi.sessionStarters[1]({ reason: "startup" });
      const sig = join(state, "pi-pty-host", "reap-offers", "pi-gcname.json");
      writeReapRequest(sig, "name-1");
      await waitFor(() => pi.messages.length === 1, "offer surfaced");
      await answerTurn(pi);
      const tool = pi.tools.get("daemon_gc_reap");
      const c = ctx();
      c.sessionManager = {
        getSessionFile: () => "/x/conv.jsonl", getEntries: () => [],
      } as never;
      const bad = await tool.execute("call-bad", { sessionName: "pi-gcname" },
        undefined, undefined, c as never);
      assertEq(bad.isError, true, "an unusable name is refused");
      assertEq(c.shutdownCalled, undefined, "the refusal keeps the session running");
      assertEq(pi.execCalls.filter((call) =>
        call.args.includes("gc-reap-ack")).length, 0,
        "no acknowledgement is sent before a usable name");
      assertEq(pi.getSessionName(), undefined, "the refused name is not set");
      const named = await tool.execute("call-good",
        { sessionName: "Reap cleanup review" }, undefined, undefined,
        c as never);
      assertEq(c.shutdownCalled, true, "the named session reaps");
      assertEq(pi.getSessionName(), "Reap cleanup review",
        "the name is set on the session before the answer");
      assert(String(named.content[0].text).includes("reaping this session"),
        "the accepted answer reports the reap");
      const ack = pi.execCalls.find((call) => call.args.includes("gc-reap-ack"));
      assert(ack !== undefined, "the daemon is answered");
    });
  });
});

test("daemon: a refused reap offer keeps the session running", async () => {
  const state = join(scratchDir(), "gc-reap-refused");
  await hosted("pi-gcrefused", async () => {
    await withEnv({ XDG_STATE_HOME: state, ...HOSTED_ENV }, async () => {
      const pi = new MockPi();
      // The daemon refuses: a non-zero answer is never permission to end.
      pi.exec = async (file: string, args: string[]) => {
        pi.execCalls.push({ file, args });
        return { code: 1, stdout: "", stderr: "refused", killed: false };
      };
      factory(pi as never);
      await pi.sessionStarters[1]({ reason: "startup" });
      const sig = join(state, "pi-pty-host", "reap-offers",
        "pi-gcrefused.json");
      writeReapRequest(sig, "refused-1");
      await waitFor(() => pi.messages.length === 1, "offer surfaced");
      await answerTurn(pi);
      const tool = pi.tools.get("daemon_gc_reap");
      const c = ctx();
      const result = await tool.execute(
        "call-1", {}, undefined, undefined, c as never);
      assertEq(c.shutdownCalled, undefined, "a refusal keeps the session");
      assert(String(result.content[0].text).includes("did not accept"),
        "the tool reports the refusal");
      assert(pi.execCalls.some((call) => call.args.includes("--release")),
        "the claim is handed back when the answer failed");
    });
  });
});

test("daemon: an empty session answers the reap offer without a model turn", async () => {
  const state = join(scratchDir(), "gc-reap-empty");
  await hosted("pi-gcempty", async () => {
    await withEnv({ XDG_STATE_HOME: state, ...HOSTED_ENV }, async () => {
      const pi = new MockPi();
      factory(pi as never);
      const c = ctx();
      c.sessionManager = {
        getSessionFile: () => "/x/conv.jsonl",
        getEntries: () => [{ type: "session_info" }],
      } as never;
      await pi.sessionStarters[1]({ reason: "startup" }, c);
      const sig = join(state, "pi-pty-host", "reap-offers", "pi-gcempty.json");
      writeReapRequest(sig, "empty-1", RUN_ID, RUN_GENERATION,
        ["turn", "empty"]);
      await waitFor(() => pi.execCalls.length >= 1, "offer answered");
      await waitFor(() => c.shutdownCalled === true, "session shuts down");
      const ack = pi.execCalls.find((call) =>
        call.args.includes("gc-reap-ack"));
      assert(ack !== undefined, "the daemon is answered");
      assert(ack.args.includes("--empty"), "the answer marks an empty session");
      assert(ack.args.includes("empty-1"), "the answer echoes the offer id");
      assertEq(pi.messages.length, 0, "no model turn is triggered");
      assertEq(pi.sentMessages.length, 0, "no message is sent");
      assertEq(pi.getSessionName(), undefined, "nothing is named");
    });
  });
});

test("daemon: a session with conversation is still asked", async () => {
  const state = join(scratchDir(), "gc-reap-asked");
  await hosted("pi-gcasked", async () => {
    await withEnv({ XDG_STATE_HOME: state, ...HOSTED_ENV }, async () => {
      const pi = new MockPi();
      factory(pi as never);
      const c = ctx();
      c.sessionManager = {
        getSessionFile: () => "/x/conv.jsonl",
        getEntries: () => [{ type: "message",
          message: { role: "assistant" } }],
      } as never;
      await pi.sessionStarters[1]({ reason: "startup" }, c);
      const sig = join(state, "pi-pty-host", "reap-offers", "pi-gcasked.json");
      writeReapRequest(sig, "asked-1", RUN_ID, RUN_GENERATION,
        ["turn", "empty"]);
      await waitFor(() => pi.messages.length === 1, "offer surfaced");
      assertEq(pi.messageOptions[0].triggerTurn, true);
      assertEq(pi.execCalls.length, 0, "no empty answer is sent");
    });
  });
});

test("daemon: a custom message blocks the empty answer", async () => {
  const state = join(scratchDir(), "gc-reap-custom");
  await hosted("pi-gccustom", async () => {
    await withEnv({ XDG_STATE_HOME: state, ...HOSTED_ENV }, async () => {
      const pi = new MockPi();
      factory(pi as never);
      const c = ctx();
      c.sessionManager = {
        getSessionFile: () => "/x/conv.jsonl",
        getEntries: () => [{ type: "custom_message" }],
      } as never;
      await pi.sessionStarters[1]({ reason: "startup" }, c);
      const sig = join(state, "pi-pty-host", "reap-offers", "pi-gccustom.json");
      writeReapRequest(sig, "custom-1", RUN_ID, RUN_GENERATION,
        ["turn", "empty"]);
      await waitFor(() => pi.messages.length === 1, "offer surfaced");
      assertEq(pi.execCalls.length, 0, "no empty answer is sent");
    });
  });
});

test("daemon: a draft blocks the empty answer", async () => {
  const state = join(scratchDir(), "gc-reap-draft");
  await hosted("pi-gcdraft", async () => {
    await withEnv({ XDG_STATE_HOME: state, ...HOSTED_ENV }, async () => {
      const pi = new MockPi();
      factory(pi as never);
      const c = ctx();
      c.sessionManager = {
        getSessionFile: () => "/x/conv.jsonl",
        getEntries: () => [],
      } as never;
      c.ui = {
        notify: () => {},
        getEditorText: () => "draft",
      } as never;
      await pi.sessionStarters[1]({ reason: "startup" }, c);
      const sig = join(state, "pi-pty-host", "reap-offers", "pi-gcdraft.json");
      writeReapRequest(sig, "draft-1", RUN_ID, RUN_GENERATION,
        ["turn", "empty"]);
      await waitFor(() => pi.messages.length === 1, "offer surfaced");
      assertEq(pi.execCalls.length, 0, "no empty answer is sent");
    });
  });
});

test("daemon: a legacy offer without answers uses the turn path", async () => {
  const state = join(scratchDir(), "gc-reap-legacy");
  await hosted("pi-gclegacy", async () => {
    await withEnv({ XDG_STATE_HOME: state, ...HOSTED_ENV }, async () => {
      const pi = new MockPi();
      factory(pi as never);
      const c = ctx();
      c.sessionManager = {
        getSessionFile: () => "/x/conv.jsonl",
        getEntries: () => [],
      } as never;
      await pi.sessionStarters[1]({ reason: "startup" }, c);
      const sig = join(state, "pi-pty-host", "reap-offers", "pi-gclegacy.json");
      writeReapRequest(sig, "legacy-1");
      await waitFor(() => pi.messages.length === 1, "offer surfaced");
      assertEq(pi.messageOptions[0].triggerTurn, true);
      assertEq(pi.execCalls.length, 0, "no empty answer is sent");
    });
  });
});

test("daemon: a refused empty answer keeps the session running", async () => {
  const state = join(scratchDir(), "gc-reap-empty-refused");
  await hosted("pi-gcemptyrefused", async () => {
    await withEnv({ XDG_STATE_HOME: state, ...HOSTED_ENV }, async () => {
      const pi = new MockPi();
      pi.exec = async (file: string, args: string[]) => {
        pi.execCalls.push({ file, args });
        return { code: 1, stdout: "", stderr: "refused", killed: false };
      };
      factory(pi as never);
      const c = ctx();
      c.sessionManager = {
        getSessionFile: () => "/x/conv.jsonl",
        getEntries: () => [],
      } as never;
      await pi.sessionStarters[1]({ reason: "startup" }, c);
      const sig = join(state, "pi-pty-host", "reap-offers",
        "pi-gcemptyrefused.json");
      writeReapRequest(sig, "empty-refused-1", RUN_ID, RUN_GENERATION,
        ["turn", "empty"]);
      await waitFor(() => pi.execCalls.some((call) =>
        call.args.includes("--release")), "claim handed back");
      assertEq(c.shutdownCalled, undefined, "a refusal keeps the session");
      assertEq(pi.messages.length, 0, "no model turn is opened");
      assertEq(pi.sentMessages.length, 0, "no message is sent");
    });
  });
});

test("daemon: a reap offer is spent once, by the turn it was raised for", async () => {
  const state = join(scratchDir(), "gc-reap-turn");
  await hosted("pi-gcturn", async () => {
    await withEnv({ XDG_STATE_HOME: state, ...HOSTED_ENV }, async () => {
      const pi = new MockPi();
      // The daemon refuses: a refusal is never permission to end the run,
      // and it leaves nothing to retry.
      pi.exec = async (file: string, args: string[]) => {
        pi.execCalls.push({ file, args });
        return { code: 1, stdout: "", stderr: "refused", killed: false };
      };
      factory(pi as never);
      await pi.sessionStarters[1]({ reason: "startup" });
      const sig = join(state, "pi-pty-host", "reap-offers", "pi-gcturn.json");
      writeReapRequest(sig, "turn-1");
      await waitFor(() => pi.messages.length === 1, "offer surfaced");
      await answerTurn(pi);
      const tool = pi.tools.get("daemon_gc_reap");
      assert(tool !== undefined, "gc reap tool registered");
      const c = ctx();
      const refused = await tool.execute(
        "call-1", {}, undefined, undefined, c as never);
      assert(String(refused.content[0].text).includes("did not accept"),
        "the first call answers the offer");
      const again = await tool.execute(
        "call-2", {}, undefined, undefined, c as never);
      assert(String(again.content[0].text).includes("no reap request"),
        "one offer is one attempt");
      assertEq(c.shutdownCalled, undefined, "a refusal keeps the session");
      // The turn that carried the first offer ends before another starts.
      for (const handler of pi.handlers.get("agent_settled") ?? []) {
        await handler({}, undefined);
      }
      // A second offer is raised while idle; its courtesy turn begins and
      // then settles: the offer is gone rather than answered by whatever
      // turn comes next.
      writeReapRequest(sig, "turn-2");
      await waitFor(() => pi.messages.length === 2, "a new offer is raised");
      await answerTurn(pi);
      for (const handler of pi.handlers.get("agent_settled") ?? []) {
        await handler({}, undefined);
      }
      const settled = await tool.execute(
        "call-3", {}, undefined, undefined, c as never);
      assert(String(settled.content[0].text).includes("no reap request"),
        "the turn that carried the offer has settled");
      assertEq(c.shutdownCalled, undefined, "no turn ends this session");
    });
  });
});

test("daemon: an offer does not survive the model turn that could answer it", async () => {
  const state = join(scratchDir(), "gc-reap-turn-end");
  await hosted("pi-gcturnend", async () => {
    await withEnv({ XDG_STATE_HOME: state, ...HOSTED_ENV }, async () => {
      const pi = new MockPi();
      // The daemon refuses: nothing here may end the session.
      pi.exec = async (file: string, args: string[]) => {
        pi.execCalls.push({ file, args });
        return { code: 1, stdout: "", stderr: "refused", killed: false };
      };
      factory(pi as never);
      await pi.sessionStarters[1]({ reason: "startup" });
      const sig = join(state, "pi-pty-host", "reap-offers",
        "pi-gcturnend.json");
      writeReapRequest(sig, "turn-end-1");
      await waitFor(() => pi.messages.length === 1, "offer surfaced");
      await answerTurn(pi);
      // The turn that bound the offer ends unanswered, and another model
      // turn of the same run arrives: the consent does not carry over.
      await pi.fire("turn_end", {}, undefined);
      await lastListener(pi, "turn_start")?.({ turnIndex: 1 }, undefined);
      const tool = pi.tools.get("daemon_gc_reap");
      const c = ctx();
      const result = await tool.execute(
        "call-1", {}, undefined, undefined, c as never);
      assert(String(result.content[0].text).includes("no reap request"),
        "the offer is spent with the turn that could answer it");
      assertEq(c.shutdownCalled, undefined, "no later turn ends a session");
      assert(!pi.execCalls.some((call) => call.args.includes("gc-reap-ack")),
        "nothing was answered");
    });
  });
});

test("daemon: an offer raised mid-run is never answered", async () => {
  const state = join(scratchDir(), "gc-reap-busy");
  await hosted("pi-gcbusy", async () => {
    await withEnv({ XDG_STATE_HOME: state, ...HOSTED_ENV }, async () => {
      const pi = new MockPi();
      factory(pi as never);
      await pi.sessionStarters[1]({ reason: "startup" });
      // A user prompt already owns the run when the daemon's offer lands.
      await startRun(pi);
      const sig = join(state, "pi-pty-host", "reap-offers", "pi-gcbusy.json");
      writeReapRequest(sig, "busy-1");
      await new Promise((resolve) => setTimeout(resolve, 200));
      assertEq(pi.messages.length, 0, "a running turn is never steered");
      const tool = pi.tools.get("daemon_gc_reap");
      assert(tool !== undefined, "gc reap tool registered");
      const c = ctx();
      const early = await tool.execute(
        "call-1", {}, undefined, undefined, c as never);
      assert(String(early.content[0].text).includes("no reap request"),
        "the offer of a spent turn is dropped, not held");
      // The turn passes and the run settles: the dropped offer is never
      // surfaced, because its eligible turn is already gone.
      await settleRun(pi);
      await new Promise((resolve) => setTimeout(resolve, 150));
      assertEq(pi.messages.length, 0, "a spent turn's offer is not surfaced");
      // The daemon's next episode writes a fresh offer, surfaced at idle.
      writeReapRequest(sig, "busy-2");
      await waitFor(() => pi.messages.length === 1,
        "the next episode's offer is surfaced");
      await answerTurn(pi);
      await tool.execute("call-2", {}, undefined, undefined, c as never);
      assertEq(c.shutdownCalled, true, "its own turn answers the fresh offer");
    });
  });
});

test("daemon: a steering delivery never binds the offer", async () => {
  const state = join(scratchDir(), "gc-reap-other");
  await hosted("pi-gcother", async () => {
    await withEnv({ XDG_STATE_HOME: state, ...HOSTED_ENV }, async () => {
      const pi = new MockPi();
      factory(pi as never);
      await pi.sessionStarters[1]({ reason: "startup" });
      const sig = join(state, "pi-pty-host", "reap-offers", "pi-gcother.json");
      writeReapRequest(sig, "other-1");
      await waitFor(() => pi.messages.length === 1, "offer surfaced");
      // Another extension's custom message starts the run: it takes the
      // offer's turn, so the offer is spent rather than bindable.
      await customRun(pi, { customType: "someone-else",
        details: { requestId: "other-1" } });
      const tool = pi.tools.get("daemon_gc_reap");
      assert(tool !== undefined, "gc reap tool registered");
      const c = ctx();
      const foreign = await tool.execute(
        "call-1", {}, undefined, undefined, c as never);
      assert(String(foreign.content[0].text).includes("no reap request"),
        "a foreign custom run spends the offer");
      // The offer's own message steered into that run is not its prompt.
      await deliver(pi, pi.sentMessages[0]);
      const steering = await tool.execute(
        "call-2", {}, undefined, undefined, c as never);
      assert(String(steering.content[0].text).includes("no reap request"),
        "steering into a run binds nothing");
      assertEq(pi.execCalls.filter(
        (call) => call.args.includes("gc-reap-ack")).length, 0,
        "no acknowledgement is sent for a run the offer never raised");
      assertEq(c.shutdownCalled, undefined, "the session stays running");
      // A genuine courtesy run still binds and answers.
      await settleRun(pi);
      writeReapRequest(sig, "other-2");
      await waitFor(() => pi.messages.length === 2,
        "a fresh offer is surfaced");
      await answerTurn(pi);
      await tool.execute("call-3", {}, undefined, undefined, c as never);
      assertEq(c.shutdownCalled, true, "its own prompt answers the offer");
    });
  });
});

test("daemon: the run an offer raised binds it before its first message", async () => {
  // pi fires before_agent_start for a custom-triggered run before the
  // message exists; the offer must survive it and be answerable.
  const state = join(scratchDir(), "gc-reap-order");
  await hosted("pi-gcorder", async () => {
    await withEnv({ XDG_STATE_HOME: state, ...HOSTED_ENV }, async () => {
      const pi = new MockPi();
      factory(pi as never);
      await pi.sessionStarters[1]({ reason: "startup" });
      const sig = join(state, "pi-pty-host", "reap-offers", "pi-gcorder.json");
      writeReapRequest(sig, "order-1");
      await waitFor(() => pi.messages.length === 1, "offer surfaced");
      const sent = pi.sentMessages[0];
      await lastListener(pi, "before_agent_start")?.({
        type: "before_agent_start", messageType: "custom",
        message: { role: "custom", customType: sent.customType,
          details: sent.details, content: [], display: true, timestamp: 0 },
      }, undefined);
      await lastListener(pi, "agent_start")?.({}, undefined);
      await lastListener(pi, "turn_start")?.({ turnIndex: 0 }, undefined);
      // No message_start at all: binding must not depend on it.
      const c = ctx();
      await pi.tools.get("daemon_gc_reap").execute(
        "call-1", {}, undefined, undefined, c as never);
      assertEq(c.shutdownCalled, true, "the offer's own run answers it");
    });
  });
});

test("daemon: a user prompt or a stale offer message spends the offer", async () => {
  const state = join(scratchDir(), "gc-reap-spent");
  await hosted("pi-gcspent", async () => {
    await withEnv({ XDG_STATE_HOME: state, ...HOSTED_ENV }, async () => {
      const pi = new MockPi();
      factory(pi as never);
      await pi.sessionStarters[1]({ reason: "startup" });
      const sig = join(state, "pi-pty-host", "reap-offers", "pi-gcspent.json");
      const tool = pi.tools.get("daemon_gc_reap");
      const c = ctx();
      writeReapRequest(sig, "spent-1");
      await waitFor(() => pi.messages.length === 1, "offer surfaced");
      await startRun(pi);
      assert(String((await tool.execute("c1", {}, undefined, undefined,
        c as never)).content[0].text).includes("no reap request"),
        "a user prompt spends the offer");
      await settleRun(pi);
      writeReapRequest(sig, "spent-2");
      await waitFor(() => pi.messages.length === 2, "second offer surfaced");
      await customRun(pi, { customType: "daemon-gc-reap",
        details: { requestId: "spent-1" } });
      assert(String((await tool.execute("c2", {}, undefined, undefined,
        c as never)).content[0].text).includes("no reap request"),
        "a stale offer's message spends the current one");
      assertEq(c.shutdownCalled, undefined, "nothing ended the session");
    });
  });
});

test("daemon: daemon_gc_reap never shuts an unhosted session down", async () => {
  const state = join(scratchDir(), "gc-reap-unhosted");
  await hosted("", async () => {
    await withEnv({ XDG_STATE_HOME: state, ...HOSTED_ENV }, async () => {
      const pi = new MockPi();
      factory(pi as never);
      const tool = pi.tools.get("daemon_gc_reap");
      const c = ctx();
      const result = await tool.execute(
        "call-1", {}, undefined, undefined, c as never);
      assertEq(c.shutdownCalled, undefined,
        "unhosted session must not shut down");
      assert(String(result.content[0].text).includes("no reap request"),
        "the tool reports nothing to answer");
      assertEq(pi.execCalls.length, 0, "nothing was asked of any daemon");
    });
  });
});

test("daemon: a quit silences publishing, the next session start lifts it", async () => {
  const state = join(scratchDir(), "publish-lifecycle");
  await hosted("pi-lifecycle", async () => {
    await withEnv({ XDG_STATE_HOME: state, ...HOSTED_ENV }, async () => {
      const pi = new MockPi();
      factory(pi as never);
      const publishes = () => pi.execCalls.filter(
        (c) => stateCommand(c.args)[0] === "state"
          && stateCommand(c.args)[2] === "busy").length;
      // session_start listeners: [reload watcher, gc reap watcher]; the
      // publish stop is the last session_shutdown listener registered.
      await pi.sessionStarters[0]({ reason: "startup" });
      // The publish-busy agent_start listener is the second registered:
      // the agent-comms receiver arms first.
      await pi.agentStarters[1]({}, ctx());
      assertEq(publishes(), 1, "a run publishes busy from agent_start");
      // A quit ends the runtime the stop guarded: a late publish is silent,
      // or a turn killed on the way out would rewrite the busy record.
      await pi.shutdownHandlers[pi.shutdownHandlers.length - 1](
        { reason: "quit" });
      await pi.agentStarters[1]({}, ctx());
      assertEq(publishes(), 1, "a dying runtime publishes nothing");
      // The next runtime in this process must publish again, or every turn
      // after the first quit would be invisible.
      await pi.sessionStarters[0]({ reason: "startup" });
      await pi.agentStarters[1]({}, ctx());
      assertEq(publishes(), 2, "the next session publishes");
    });
  });
});

test("daemon: reload signal is a no-op outside hosting", async () => {
  const state = join(scratchDir(), "signal-unhosted");
  await hosted("", async () => {
    await withEnv({ XDG_STATE_HOME: state, ...HOSTED_ENV }, async () => {
      assertEq(reloadSignalDir(), "", "no signal path without hosting");
      const pi = new MockPi();
      factory(pi as never);
      await pi.sessionStarters[0]({ reason: "startup" });
      const dir = join(state, "pi-pty-host", "extensions-reload", "pi-other");
      mkdirSync(dir, { recursive: true });
      writeReloadRequest(join(dir, "unhosted.json"), "unhosted");
      await new Promise((resolve) => setTimeout(resolve, 100));
      assertEq(pi.messages.length, 0, "unhosted sessions are never signaled");
    });
  });
});

test("daemon: the signal follows the state root of the hosting daemon", async () => {
  const legacy = join(scratchDir(), "legacy-state");
  const service = join(scratchDir(), "service-state");
  await hosted("pi-servicetest", async () => {
    await withEnv({ XDG_STATE_HOME: legacy, PI_DAEMON_STATE_DIR: service,
      ...HOSTED_ENV },
      async () => {
        assertEq(reloadSignalDir(),
          join(service, "extensions-reload", "pi-servicetest"),
          "the service's root wins over the legacy one");
        const pi = new MockPi();
        factory(pi as never);
        await pi.sessionStarters[0]({ reason: "startup" });
        const dir = join(service, "extensions-reload", "pi-servicetest");
        writeReloadRequest(join(dir, "round-1.json"), "round-1");
        await waitFor(() => pi.messages.length === 1, "queued reload command");
        const stale = join(legacy, "pi-pty-host", "extensions-reload",
          "pi-servicetest");
        mkdirSync(stale, { recursive: true });
        writeReloadRequest(join(stale, "round-1.json"), "round-1");
        await new Promise((resolve) => setTimeout(resolve, 100));
        assertEq(pi.messages.length, 1, "the legacy root is not watched");
      });
  });
});

test("daemon: hasServiceUnit probes the unit only on POSIX", async () => {
  const installed = new ExecScript([{ code: 0, stdout: "pi-daemon.service enabled enabled\n" }]);
  const linux = new RcBackground(
    installed.run.bind(installed), undefined, undefined, "linux");
  assert(await linux.hasServiceUnit(), "an installed unit is service-managed");
  assertEq(installed.calls[0].join(" "),
    "--user list-unit-files --no-legend pi-daemon.service");
  // A POSIX host without the unit (or without systemd at all) is not
  // service-managed: nothing there can restart the daemon for it.
  const missing = new ExecScript([{ code: 0, stdout: "" }]);
  assert(!await new RcBackground(
    missing.run.bind(missing), undefined, undefined, "linux",
  ).hasServiceUnit(), "an empty unit list is not managed");
  const nosystemd = new ExecScript([{ code: 1, stderr: "Failed to connect to bus" }]);
  assert(!await new RcBackground(
    nosystemd.run.bind(nosystemd), undefined, undefined, "linux",
  ).hasServiceUnit(), "a failed systemctl probe is not service-managed");
  const win = new ExecScript([]);
  assert(!await new RcBackground(
    win.run.bind(win), undefined, undefined, "win32",
  ).hasServiceUnit(), "Windows has no service manager");
  assertEq(win.calls.length, 0, "win32 never probes systemctl");
});

test("daemon: manual /daemon-reload prefers the unit where managed", async () => withPlatform("linux", async () => {
  const state = join(scratchDir(), "reload-unit");
  await hosted("pi-unit", async () => {
    await withEnv({ XDG_STATE_HOME: state, ...HOSTED_ENV }, async () => {
      const exe = new ExecScript([
        (args: string[]) =>
          args[0] === "--user" && args[1] === "list-unit-files"
          ? { code: 0, stdout: "pi-daemon.service enabled enabled\n" }
          : { code: 0 },
      ]);
      class UnitPi extends MockPi {
        override async exec(file: string, args: string[]): Promise<ExeResult> {
          return exe.run(file, args);
        }
      }
      const pi = new UnitPi();
      factory(pi as never);
      await pi.sessionStarters[0]({ reason: "startup" });
      const c = ctx() as never as { reload: () => Promise<void> };
      c.reload = async () => {};
      const cmd = pi.commands.get("daemon-reload") as {
        handler: (args: unknown[], ctx: unknown) => Promise<void>;
      };
      exe.calls.length = 0;
      await cmd.handler([], c);
      const probe = exe.calls.find((a) => a[1] === "list-unit-files");
      assert(probe, "the unit probe leads the path choice");
      assert(exe.calls.some((a) => a.join(" ") === "--user restart pi-daemon.service"),
        "a managed daemon restarts through the unit, staying supervised");
      assert(!exe.calls.some((a) => a[0] === "daemon-restart"),
        "the retired handover is never asked for");
      await pi.shutdownHandlers[0]({ reason: "quit" });
    });
  });
}));

test("daemon: manual /daemon-reload asks the operator without a unit", async () => withPlatform("linux", async () => {
  const state = join(scratchDir(), "reload-no-unit");
  await hosted("pi-nounit", async () => {
    await withEnv({ XDG_STATE_HOME: state, ...HOSTED_ENV }, async () => {
      const exe = new ExecScript([
        (args: string[]) =>
          args[0] === "--user" && args[1] === "list-unit-files"
          ? { code: 0, stdout: "" }
          : { code: 0 },
      ]);
      class NoUnitPi extends MockPi {
        override async exec(file: string, args: string[]): Promise<ExeResult> {
          return exe.run(file, args);
        }
      }
      const pi = new NoUnitPi();
      factory(pi as never);
      await pi.sessionStarters[0]({ reason: "startup" });
      const notes: string[] = [];
      const c = ctx() as never as {
        reload: () => Promise<void>;
        ui: { notify: (text: string, level: string) => void };
      };
      c.reload = async () => {};
      c.ui = { notify: (text: string) => notes.push(text) };
      const cmd = pi.commands.get("daemon-reload") as {
        handler: (args: unknown[], ctx: unknown) => Promise<void>;
      };
      exe.calls.length = 0;
      await cmd.handler([], c);
      assert(!exe.calls.some((a) => a[0] === "daemon-restart"),
        "the retired handover is not asked for");
      assert(!exe.calls.some((a) => a.join(" ").includes("restart pi-daemon.service")),
        "the unit restart is never attempted");
      assert(notes.some((note) => note.includes("pi-rc daemon-stop")
        && note.includes("pi-rc daemon-start")),
        "the operator is told to stop and start the daemon");
      await pi.shutdownHandlers[0]({ reason: "quit" });
    });
  });
}));

test("daemon: manual /daemon-reload stops and starts the daemon on win32", async () => withPlatform("win32", async () => {
  const state = join(scratchDir(), "reload-win32");
  await hosted("pi-win", async () => {
    await withEnv({
      XDG_STATE_HOME: state,
      XDG_RUNTIME_DIR: join(scratchDir(), "runtime-reload-win32"),
      TEMP: join(scratchDir(), "temp-reload-win32"),
      ...HOSTED_ENV,
    }, async () => {
      // A published endpoint keeps the supervisor from spawning a daemon:
      // the reload only has to stop and let the supervisor start it again.
      mkdirSync(dirname(endpointPath()), { recursive: true });
      writeFileSync(endpointPath(), "{}");
      const exe = new ExecScript([{ code: 0 }]);
      class WinPi extends MockPi {
        override async exec(file: string, args: string[]): Promise<ExeResult> {
          return exe.run(file, args);
        }
      }
      const pi = new WinPi();
      factory(pi as never);
      await pi.sessionStarters[0]({ reason: "startup" });
      const notes: string[] = [];
      const c = ctx() as never as {
        reload: () => Promise<void>;
        ui: { notify: (text: string, level: string) => void };
      };
      c.reload = async () => {};
      c.ui = { notify: (text: string) => notes.push(text) };
      const cmd = pi.commands.get("daemon-reload") as {
        handler: (args: unknown[], ctx: unknown) => Promise<void>;
      };
      exe.calls.length = 0;
      await cmd.handler([], c);
      assertEq(exe.calls[0]?.[0], "daemon-stop",
        "Windows reloads by stopping the daemon");
      assertEq(notes.length, 0, "a managed host needs no operator instruction");
      await pi.shutdownHandlers[0]({ reason: "quit" });
    });
  });
}));

test("daemon: windowless python prefers the GUI-subsystem twin", async () => {
  // A console interpreter would flash a window when the detached daemon
  // starts; the GUI-subsystem twin must lead the candidate list.
  assertEq(
    windowlessCandidates("C:\\Python311\\python.exe")[0],
    "C:\\Python311\\pythonw.exe",
    "python.exe maps to its pythonw twin",
  );
  assertEq(windowlessCandidates("python3.exe")[0], "pythonw.exe",
    "python3.exe maps to pythonw.exe");
  assertEq(windowlessCandidates("py.exe")[0], "pyw", "py.exe maps to pyw");
  assert(windowlessCandidates("python").includes("pythonw"),
    "bare python offers pythonw");
});

/** Expects rejection; the caller names the invariant in message. */
async function assertReject(fn: () => Promise<unknown>, message: string): Promise<void> {
  let threw = false;
  try {
    await fn();
  } catch {
    threw = true;
  }
  assert(threw, message);
}

/** A supervisor whose ensure() publishes the endpoint, so the win32
 *  restart path is exercisable without a real windowless spawn. */
class EnsureWritesEndpoint extends DaemonSupervisor {
  override async ensure(): Promise<boolean> {
    mkdirSync(dirname(endpointPath()), { recursive: true });
    writeFileSync(endpointPath(), "{}");
    return false;
  }
}

/** A supervisor that records detached spawns instead of forking one. */
class RecordingSpawn extends DaemonSupervisor {
  spawns = 0;
  protected override spawnDetached(_log: number): any {
    this.spawns++;
    return {};
  }
}

test("daemon: supervisor starts the unit where the service manager owns it", async () => {
  const exe = new ExecScript([
    (args: string[]) => {
      if (args[0] === "--user" && args[1] === "is-active") {
        return { code: 3, stdout: "inactive\n" };
      }
      if (args[0] === "--user" && args[1] === "list-unit-files") {
        return { code: 0, stdout: "pi-daemon.service enabled enabled\n" };
      }
      return { code: 0 };
    },
  ]);
  const sup = new DaemonSupervisor("/x/pi-daemon", "linux",
    new ProcessRunner(exe.run.bind(exe), "linux"));
  assert(await sup.ensure(), "a dead unit is started");
  const verbs = exe.calls.map((a) => a[1]);
  assert(verbs.includes("is-active"), "the active probe leads");
  assert(verbs.includes("start"), "the dead unit is started");
});

test("daemon: supervisor is a no-op while the unit is active", async () => {
  const exe = new ExecScript([
    (args: string[]) => args[1] === "is-active"
      ? { code: 0, stdout: "active\n" } : { code: 0 },
  ]);
  const sup = new DaemonSupervisor("/x/pi-daemon", "linux",
    new ProcessRunner(exe.run.bind(exe), "linux"));
  assert(!await sup.ensure(), "an active unit needs no start");
  assertEq(exe.calls.length, 1, "only the active probe ran");
});

test("daemon: supervisor spawns detached where no service manager exists", async () => {
  await hosted("pi-spawn", async () => {
    await withEnv({ XDG_STATE_HOME: join(scratchDir(), "state-spawn") },
      async () => {
    rmSync(endpointPath(), { force: true });
    const exe = new ExecScript([
      (args: string[]) => args[0] === "--user" && args[1] === "list-unit-files"
        ? { code: 0, stdout: "" } : { code: 0 },
    ]);
    const sup = new RecordingSpawn("/x/pi-daemon", "linux",
      new ProcessRunner(exe.run.bind(exe)));
    assert(await sup.ensure(), "a missing endpoint triggers the detached spawn");
    assertEq(sup.spawns, 1);
    assert(!exe.calls.some((a) => a[1] === "start"),
      "systemd is never asked to start what it does not own");
    });
  });
});

test("daemon: supervisor falls back when systemctl is absent", async () => {
  await hosted("pi-fallback", async () => {
    await withEnv({ XDG_STATE_HOME: join(scratchDir(), "state-fallback") },
      async () => {
    rmSync(endpointPath(), { force: true });
    const sup = new RecordingSpawn("/x/pi-daemon", "linux",
      new ProcessRunner(async () => {
        throw new Error("spawn systemctl ENOENT");
      }));
    assert(await sup.ensure(), "a failed probe falls back to the spawn");
    assertEq(sup.spawns, 1);
    });
  });
});

test("daemon: supervisor swallows a failed unit start", async () => {
  const exe = new ExecScript([
    (args: string[]) => {
      if (args[0] === "--user" && args[1] === "is-active") {
        return { code: 3, stdout: "failed\n" };
      }
      if (args[0] === "--user" && args[1] === "list-unit-files") {
        return { code: 0, stdout: "pi-daemon.service enabled enabled\n" };
      }
      return { code: 1, stderr: "Failed to start pi-daemon.service." };
    },
  ]);
  const sup = new DaemonSupervisor("/x/pi-daemon", "linux",
    new ProcessRunner(exe.run.bind(exe), "linux"));
  assert(!await sup.ensure(),
    "ensure is best-effort and never throws on a failed start");
});

test("daemon: restartService restarts the systemd unit on POSIX", async () => {
  const exe = new ExecScript([{ code: 0 }]);
  const app = new RcBackground(exe.run.bind(exe), undefined, undefined, "linux");
  await app.restartService();
  assertEq(exe.calls[0].join(" "), "--user restart pi-daemon.service");
});

test("daemon: restartService throws with systemctl's failure detail", async () => {
  const exe = new ExecScript([{ code: 1, stderr: "Unit pi-daemon.service not found." }]);
  const app = new RcBackground(exe.run.bind(exe), undefined, undefined, "linux");
  await assertReject(
    () => app.restartService(),
    "a failed unit restart must surface its detail",
  );
});

test("daemon: restartService stops and respawns the daemon on win32", async () => {
  // Resolve the endpoint under a scratch runtime on every platform. A
  // POSIX host would otherwise fall back to /run/user/<uid>, and the
  // helper's write would clobber a live daemon's endpoint file.
  await withEnv({
    XDG_RUNTIME_DIR: join(scratchDir(), "runtime-restart"),
    TEMP: join(scratchDir(), "temp-restart"),
  }, async () => {
    const exe = new ExecScript([{ code: 0 }]);
    const app = new RcBackground(
      exe.run.bind(exe),
      undefined,
      new EnsureWritesEndpoint(),
      "win32",
    );
    await app.restartService();
    assertEq(exe.calls[0][0], "daemon-stop");
    assert(existsSync(endpointPath()), "endpoint republished by ensure()");
  });
});

/** Runs fn with a hosted-session env and awaits the body. */
