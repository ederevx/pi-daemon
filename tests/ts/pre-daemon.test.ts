/**
 * pi-daemon — pre-daemon.ts onboarding tool tests.
 * PreDaemonTool must register the catalog tool, gate its own tools — the
 * offload extension's bash included, but only while offloading is enabled
 * — until the catalog is read, and reset per session. It defines no
 * custom renderer, so pi's native collapsed rendering applies.
 */

import { test, assert, assertEq } from "./harness.ts";
import { PreDaemonTool, default as factory } from "../../pi/extensions/pre-daemon.ts";

type Handler = (event: any, ctx?: any) => any;

/** Every tool the extension gates; `pre_daemon` is the way in. */
const GATED = [
  "bash",
  "daemon_tasks",
  "daemon_gc_reap",
  "comms_send",
  "comms_ack",
  "comms_spawn",
  "peers",
  "comms_sessions",
  "comms_reach",
  "comms_input",
  "comms_session_wait",
];

class MockPi {
  readonly tools = new Map<string, any>();
  readonly handlers = new Map<string, Handler[]>();
  /** Counts any attempt to run a command or send a message. */
  contacted = 0;

  on(name: string, handler: Handler): void {
    const list = this.handlers.get(name) ?? [];
    list.push(handler);
    this.handlers.set(name, list);
  }

  registerTool(def: any): void {
    this.tools.set(def.name, def);
  }

  /** What pi hands a gate: every registered tool and its annotations. */
  getAllTools(): Array<{ name: string; annotations?: Record<string, unknown> }> {
    return [...this.tools.values()].map((tool) => ({
      name: tool.name,
      ...(tool.annotations ? { annotations: tool.annotations } : {}),
    }));
  }

  /** The tools declared to the model; unset means every registration,
   *  as pi activates a direct tool when it is registered. */
  active?: Set<string>;

  getActiveTools(): string[] {
    return this.active ? [...this.active] : [...this.tools.keys()];
  }

  exec(): never {
    this.contacted += 1;
    throw new Error("the catalog must not run anything");
  }

  sendMessage(): never {
    this.contacted += 1;
    throw new Error("the catalog must not send anything");
  }

  gate(): Handler {
    return this.handlers.get("tool_call")![0];
  }

  sessionStart(): Handler {
    return this.handlers.get("session_start")![0];
  }

  async runTool<T = { content: Array<{ text: string }>; details?: unknown }>(
    name: string,
  ): Promise<T> {
    const tool = this.tools.get(name);
    assert(tool?.execute, `${name} has execute`);
    return tool.execute("call1", {}, undefined, undefined, {});
  }
}

interface Mounted {
  pi: MockPi;
  policy: { enabled(): boolean };
  /** Flip the injected offload policy. */
  setOffloading(enabled: boolean): void;
}

/** Register the tool with an injected offload policy. */
function mount(offloading = true): Mounted {
  const pi = new MockPi();
  let on = offloading;
  const policy = { enabled: () => on };
  new PreDaemonTool(policy).register(pi as never);
  return {
    pi,
    policy,
    setOffloading: (enabled: boolean) => {
      on = enabled;
    },
  };
}

test("pre-daemon: registers the catalog tool, gate, and session reset", () => {
  const { pi } = mount();
  assert(pi.tools.has("pre_daemon"), "pre_daemon tool registered");
  assertEq(pi.tools.get("pre_daemon").annotations.readOnlyHint, true);
  assertEq(pi.tools.get("pre_daemon").renderResult, undefined, "no custom result renderer");
  assertEq(pi.tools.get("pre_daemon").renderCall, undefined, "no custom call renderer");
  assertEq(pi.handlers.get("tool_call")?.length, 1, "one gate handler");
  assertEq(pi.handlers.get("session_start")?.length, 1, "one reset handler");
  // The package entry point wires the same surface.
  const wired = new MockPi();
  factory(wired as never);
  assert(wired.tools.has("pre_daemon"), "the factory registers the tool too");
  const declaration = pi.tools.get("pre_daemon").annotations.piGateEscape;
  assertEq(declaration?.version, 1, "the escape declaration is versioned");
  assertEq(
    JSON.stringify(declaration?.admits),
    JSON.stringify(["pre_daemon"]),
    "the catalog declares only its own escape",
  );
});

test("pre-daemon: gates ordinary work while admitting live valid escapes", async () => {
  const { pi } = mount();
  const gate = pi.gate();
  for (const name of GATED) {
    const result = await gate({ toolName: name });
    assertEq(result?.block, true, `${name} blocked before pre_daemon`);
  }
  const bash = await gate({ toolName: "bash" });
  assert(
    bash.reason.includes("not run locally or submitted to the daemon"),
    "bash's reason rules out both execution paths",
  );
  assert(bash.reason.includes("Call pre_daemon first"), "bash's reason names the way in");

  // A declaration is resolved from the live registrations and admits only
  // the tools it names. `peers` is this extension's own, so a declaration
  // on another registration is the whole escape here.
  const declare = (escape: unknown) =>
    pi.registerTool({
      name: "pre_memory",
      annotations: { piGateEscape: escape },
      execute: async () => ({ content: [] }),
    });
  declare({ version: 2, admits: ["peers"] });
  assertEq(
    (await gate({ toolName: "peers" }))?.block,
    true,
    "an unknown declaration version admits nothing",
  );
  declare({ version: 1, admits: ["peers"] });
  assertEq(await gate({ toolName: "peers" }), undefined, "a declared escape runs");
  assertEq(
    (await gate({ toolName: "daemon_tasks" }))?.block,
    true,
    "and it opens nothing else",
  );
  pi.tools.delete("pre_memory");
  assertEq(
    (await gate({ toolName: "peers" }))?.block,
    true,
    "removing the declaration closes it again",
  );
  assertEq(
    (await gate({ toolName: "daemon_tasks" }))?.block,
    true,
    "ordinary daemon work stayed blocked throughout",
  );
});

test("pre-daemon: gate never touches other tools", async () => {
  const { pi } = mount();
  const gate = pi.gate();
  for (const name of ["read", "grep", "ls", "write", "team_ls", "pre_memory"]) {
    assertEq(await gate({ toolName: name }), undefined, `${name} untouched`);
  }
  assertEq(await gate({ toolName: "pre_daemon" }), undefined, "the way in is never gated");
});

test("pre-daemon: a disabled offload leaves bash ungated and unacknowledged", async () => {
  const mounted = mount(false);
  const gate = mounted.pi.gate();
  assertEq(await gate({ toolName: "bash" }), undefined, "the local shell owes nothing");
  assertEq(
    (await gate({ toolName: "daemon_tasks" }))?.block,
    true,
    "the daemon tools still need the catalog",
  );
  mounted.setOffloading(true);
  assertEq(
    (await gate({ toolName: "bash" }))?.block,
    true,
    "passing disabled bash did not acknowledge the session",
  );
});

test("pre-daemon: reading the catalog unlocks every gated tool", async () => {
  const { pi } = mount();
  const result = await pi.runTool("pre_daemon");
  assert(result.content[0].text.includes("pre_daemon"), "catalog text");
  assertEq(pi.contacted, 0, "the catalog touches no command or message surface");
  assertEq(await pi.gate()({ toolName: "daemon_tasks" }), undefined, "daemon tools unlocked");
  assertEq(await pi.gate()({ toolName: "bash" }), undefined, "bash unlocked");
});

test("pre-daemon: the gate acknowledges a direct call and session_start resets it", async () => {
  const { pi } = mount();
  await pi.sessionStart()({}, { hasUI: false });
  assertEq((await pi.gate()({ toolName: "bash" }))?.block, true, "blocked after a reset");
  assertEq(await pi.gate()({ toolName: "pre_daemon" }), undefined, "ack via gate");
  assertEq(await pi.gate()({ toolName: "bash" }), undefined, "unlocked again");
  for (const name of GATED.filter((each) => each !== "bash")) {
    const result = await pi.gate()({ toolName: name });
    assertEq(result, undefined, `${name} unlocked`);
  }
  await pi.sessionStart()({}, { hasUI: false });
  assertEq(
    (await pi.gate()({ toolName: "daemon_tasks" }))?.block,
    true,
    "a new session starts closed",
  );
});

test("pre-daemon: an undeclared pre_daemon admits instead of deadlocking", async () => {
  const { pi } = mount();
  const gate = pi.gate();
  // A conversation resumed after a reinstall recorded pre_daemon removed:
  // it is registered and its hook is live, but the model is not offered it.
  pi.active = new Set(GATED);
  for (const name of GATED) {
    assertEq(
      await gate({ toolName: name }),
      undefined,
      `${name} admitted while pre_daemon is undeclared`,
    );
  }
  pi.active.add("pre_daemon");
  assertEq(
    (await gate({ toolName: "daemon_tasks" }))?.block,
    true,
    "declaring the way in closes the gate again: admitting never acknowledged",
  );
});

test("pre-daemon: catalog states the tools, the conditional prerequisite, and the fallback", () => {
  const catalog = new PreDaemonTool().catalog();
  for (const name of GATED) {
    assert(catalog.includes(name), `catalog names ${name}`);
  }
  assert(catalog.includes("Conventions:"), "catalog has conventions");
  assert(catalog.includes("Features:"), "catalog has a feature summary");
  assert(
    catalog.includes("before bash when offloading is enabled"),
    "the prerequisite is stated for the offloaded shell",
  );
  assert(
    catalog.includes("When offloading is disabled, bash runs locally"),
    "the disabled-offload exception is stated",
  );
  assert(
    catalog.includes("after the acknowledgement, while offloading is enabled"),
    "the unreachable fallback is scoped to an acknowledged session",
  );
  assert(
    catalog.includes("nothing is delivered back automatically"),
    "the offloaded bash claim states that nothing is delivered back",
  );
  assert(
    catalog.includes("Waiting is always your own call"),
    "the catalogue states that waiting is the agent's own call",
  );
  assert(catalog.includes("Delegation:"), "catalog advertises delegation");
  assert(
    catalog.includes("spawn one session per unit with comms_spawn"),
    "the delegation section names the spawn path",
  );
  assert(
    catalog.includes("Keep integration, verification, and every write to shared state"),
    "the spawning session keeps integration and shared-state writes",
  );
  assert(
    catalog.includes("stand-in for the in-session child-agent tool"),
    "the catalog names spawning as the child-agent stand-in",
  );
  const prerequisite = catalog.split("\n")
    .find((line) => line.includes("Call pre_daemon once per session before"));
  assert(
    prerequisite && !prerequisite.includes("daemon_gc_reap"),
    "the reap answer has no pre_daemon prerequisite",
  );
  assert(
    catalog.includes("except daemon_gc_reap"),
    "the catalog entry states the exception",
  );
});
