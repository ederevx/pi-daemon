/**
 * pi-daemon — the delegation gate.
 *
 * A session names its independently bounded units before its first
 * implementation call, keeps several of them only under an exemption, and
 * is asked again once the work has grown past the configured share of the
 * model's window or the conversation was compacted. A missing measurement
 * never blocks an assessed session, a spawned session is exempt, and the
 * tool declares the escape that keeps every other gate's way in reachable.
 */

import {
	assert,
	assertEq,
	assertMatches,
	test,
	withEnv,
} from "./harness.ts";
import { DelegationContract } from "../../pi/extensions/delegation/contract.ts";
import { DelegationGate } from "../../pi/extensions/delegation/gate.ts";
import { DelegationLedger } from "../../pi/extensions/delegation/ledger.ts";
import { ReuseGate } from "../../pi/extensions/delegation/reuse-gate.ts";
import { TaskSizer } from "../../pi/extensions/delegation/task-size.ts";
import { PreDelegationTool } from "../../pi/extensions/delegation/tool.ts";
import { DelegationPolicy } from "../../pi/extensions/settings/delegation-policy.ts";

type Handler = (event: unknown, ctx?: unknown) => unknown;

/** pi's registration surface, and the two reads a gate makes. */
class MockPi {
  readonly tools = new Map<string, any>();
  readonly handlers = new Map<string, Handler[]>();
  /** The tools pi offers the model; undefined reads as everything. */
  active: string[] | undefined;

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

  getActiveTools(): string[] | undefined {
    return this.active;
  }

  /** Every gate decision this extension registered, first refusal wins. */
  gate(event: { toolName: string; input?: Record<string, unknown> }, ctx: unknown) {
    const handlers = this.handlers.get("tool_call") ?? [];
    assert(handlers.length > 0, "the gates are registered");
    let decision: { block?: boolean; reason?: string } | undefined;
    for (const handler of handlers) {
      const answer = handler(event, ctx) as { block?: boolean; reason?: string } | undefined;
      if (answer?.block) decision ??= answer;
    }
    return decision;
  }
}

/** A session file: every entry, and the branch a gate reads. */
class Session {
  readonly entries: any[] = [];
  readonly branch: any[] = [];
  usage: { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
  throwing = false;

  ctx(): unknown {
    return {
      sessionManager: {
        getSessionId: () => "session-a",
        getBranch: () => this.branch,
        getEntries: () => this.entries,
      },
      getContextUsage: () => {
        if (this.throwing) throw new Error("no model");
        return this.usage;
      },
    };
  }

  /** One reading the model window reports. */
  size(tokens: number, window = 100000): void {
    this.usage = { tokens, contextWindow: window, percent: null };
  }

  /** One tool result, on the file and on the branch. */
  result(toolName: string, details: unknown, isError = false): void {
    const entry = {
      type: "message",
      message: { role: "toolResult", toolName, isError, details },
    };
    this.entries.push(entry);
    this.branch.push(entry);
  }

  /** A receipt as the assessment tool records it. */
  receipt(receipt: Record<string, unknown>): void {
    this.result(DelegationContract.TOOL, { receipt });
  }

  /** A launch answer as the comms tool records it. */
  spawn(answer: Record<string, unknown>, argv: string[] = ["spawn"]): void {
    this.result("comms_spawn", { answer, argv });
  }

  compaction(): void {
    const entry = { type: "compaction" };
    this.entries.push(entry);
    this.branch.push(entry);
  }
}

interface Options {
  band?: number;
  enabled?: boolean;
}

/** One composed owner: the real tool, gate, ledger, sizer and policy. */
function owner(options: Options = {}) {
  const pi = new MockPi();
  const store = {
    section: () => ({
      delegation: {
        enabled: options.enabled ?? true,
        bandPercent: options.band ?? 10,
      },
    }),
  };
  const policy = new DelegationPolicy(store);
  const ledger = new DelegationLedger();
  const sizer = new TaskSizer(policy);
  const contract = new DelegationContract();
  new PreDelegationTool(ledger, sizer, contract).register(pi);
  new DelegationGate(policy, ledger, sizer, contract).register(pi);
  new ReuseGate(policy, contract).register(pi);
  return { pi, ledger, sizer, contract, policy };
}

/** Run the assessment tool with what the model would supply. */
async function assess(
  pi: MockPi,
  ctx: unknown,
  params: Record<string, unknown>,
  toolCallId = "call-1",
): Promise<any> {
  const tool = pi.tools.get(DelegationContract.TOOL);
  assert(tool, "the assessment tool is registered");
  return tool.execute(toolCallId, params, undefined, undefined, ctx);
}

/** Assess, then record the receipt the way pi persists the result. */
async function assessed(
  pi: MockPi,
  session: Session,
  params: Record<string, unknown>,
): Promise<any> {
  const answer = await assess(pi, session.ctx(), params);
  assert(!answer.isError, `assessment refused: ${answer.content[0].text}`);
  session.result(DelegationContract.TOOL, answer.details);
  return answer;
}

const SPLIT = {
  acknowledge: true,
  decision: "split",
  units: [{ id: "one", work: "first unit" }, { id: "two", work: "second unit" }],
  reason: "two bounded units",
};

/** The agent ids a receipt assigned. */
function agentIds(answer: any): string[] {
  return answer.details.receipt.units.map((unit: any) => unit.agentId);
}

test("the assessment tool declares its escape and registers both gates", () => {
  const { pi } = owner();
  const tool = pi.tools.get(DelegationContract.TOOL);
  assert(tool, "the tool is registered");
  assertEq(tool.annotations?.readOnlyHint, true, "read-only hint");
  const escape = tool.annotations?.piGateEscape;
  assertEq(escape?.version, 1, "escape version");
  assertEq(escape?.admits?.join(","), DelegationContract.TOOL, "admits its own tool");
  assertEq(pi.handlers.get("tool_call")?.length, 2, "the gate and the reuse gate");
  assert(!pi.handlers.get("session_start"), "the gate keeps no session state");
});

test("implementation tools wait for an assessment, and nothing else does", async () => {
  const { pi } = owner();
  const session = new Session();
  for (const toolName of ["edit", "write", "bash", "powershell"]) {
    const decision = pi.gate({ toolName, input: {} }, session.ctx());
    assertEq(decision?.block, true, `${toolName} is gated`);
    assertMatches(decision?.reason ?? "", /Call pre_delegation/);
    assertMatches(decision?.reason ?? "", /has not assessed delegation/);
  }
  assertEq(
    pi.gate({ toolName: "daemon_tasks", input: { action: "submit" } }, session.ctx())?.block,
    true,
    "a submitted command is work",
  );
  for (const [toolName, input] of [
    ["daemon_tasks", { action: "list" }],
    ["read", {}],
    ["comms_spawn", {}],
    ["comms_ack", {}],
    ["pre_memory", {}],
  ] as const) {
    assertEq(pi.gate({ toolName, input }, session.ctx()), undefined, `${toolName} passes`);
  }
});

test("a receipt on the branch opens the gate; a stale one does not", async () => {
  const { pi } = owner();
  const session = new Session();
  await assessed(pi, session, SPLIT);
  assertEq(pi.gate({ toolName: "edit", input: {} }, session.ctx()), undefined, "assessed");

  const errored = new Session();
  errored.result(DelegationContract.TOOL, { receipt: { ...SPLIT, version: 1 } }, true);
  assertEq(pi.gate({ toolName: "edit", input: {} }, errored.ctx())?.block, true,
    "an errored result records nothing");

  const older = new Session();
  older.receipt({ ...SPLIT, version: 0 });
  assertEq(pi.gate({ toolName: "edit", input: {} }, older.ctx())?.block, true,
    "an older version stops counting");

  const other = new Session();
  other.receipt({ ...SPLIT, version: 1 });
  other.branch.length = 0; // Another branch: the receipt is not on this one.
  assertEq(pi.gate({ toolName: "edit", input: {} }, other.ctx())?.block, true,
    "a receipt off the branch does not count");
});

test("growth inside the band passes; at the band it blocks and reports the figure", async () => {
  const { pi } = owner();
  const session = new Session();
  session.size(1000);
  await assessed(pi, session, SPLIT);

  session.size(10900);
  assertEq(pi.gate({ toolName: "edit", input: {} }, session.ctx()), undefined,
    "9.9% is inside a 10% band");

  session.size(11000);
  const decision = pi.gate({ toolName: "edit", input: {} }, session.ctx());
  assertEq(decision?.block, true, "10% outgrows the assessment");
  assertMatches(decision?.reason ?? "", /outgrown/);
  assertMatches(decision?.reason ?? "", /grown 10\.0% of the window/);

  await assessed(pi, session, SPLIT);
  assertEq(pi.gate({ toolName: "edit", input: {} }, session.ctx()), undefined,
    "a fresh assessment covers it");

  // The same growth in a larger window is a smaller share: the band is
  // relative to the model, not an absolute token count.
  const wide = owner();
  const wideSession = new Session();
  wideSession.size(1000, 200000);
  await assessed(wide.pi, wideSession, SPLIT);
  wideSession.size(11000, 200000);
  assertEq(wide.pi.gate({ toolName: "edit", input: {} }, wideSession.ctx()), undefined,
    "5% of a wider window stays inside the band");
});

test("a compaction after the receipt re-arms; one before it does not", async () => {
  const { pi } = owner();
  const session = new Session();
  session.size(1000);
  session.compaction();
  await assessed(pi, session, SPLIT);
  assertEq(pi.gate({ toolName: "edit", input: {} }, session.ctx()), undefined,
    "the assessment followed the compaction");

  session.compaction();
  const decision = pi.gate({ toolName: "edit", input: {} }, session.ctx());
  assertEq(decision?.block, true, "a compaction outgrows the measurement");
  assertMatches(decision?.reason ?? "", /was compacted since the last assessment/);
});

test("an unknown measurement never blocks an assessed session, and band 0 never re-arms", async () => {
  const { pi } = owner();
  const session = new Session();
  session.size(1000);
  await assessed(pi, session, SPLIT);

  session.usage = undefined;
  assertEq(pi.gate({ toolName: "edit", input: {} }, session.ctx()), undefined,
    "no model, no figure, no block");
  session.size(1);
  session.usage!.tokens = null;
  assertEq(pi.gate({ toolName: "edit", input: {} }, session.ctx()), undefined,
    "unknown tokens are not a measurement");
  session.throwing = true;
  assertEq(pi.gate({ toolName: "edit", input: {} }, session.ctx()), undefined,
    "a throwing reader is not a measurement");

  const off = owner({ band: 0 });
  const offSession = new Session();
  offSession.size(1000);
  await assessed(off.pi, offSession, SPLIT);
  offSession.size(99000);
  assertEq(off.pi.gate({ toolName: "edit", input: {} }, offSession.ctx()), undefined,
    "band 0 asks once");
});

test("an assessment contradicting itself or the measurement is refused", async () => {
  const { pi } = owner();
  const session = new Session();

  const one = await assess(pi, session.ctx(), { ...SPLIT, units: [SPLIT.units[0]] });
  assertEq(one.isError, true, "a split of one unit is refused");
  assertMatches(one.content[0].text, /two or more units/);

  const repeated = await assess(pi, session.ctx(), {
    ...SPLIT,
    units: [{ id: "one", work: "a" }, { id: "one", work: "b" }],
  });
  assertEq(repeated.isError, true, "ids must be distinct");
  assertMatches(repeated.content[0].text, /each unit needs its own id/);

  const kept = await assess(pi, session.ctx(), { ...SPLIT, decision: "keep" });
  assertEq(kept.isError, true, "keeping two units needs an exemption");
  assertMatches(kept.content[0].text, /keep contradicts the task's size/);
  assertEq(session.branch.length, 0, "a refused assessment records nothing");

  const exempt = await assess(pi, session.ctx(), {
    ...SPLIT, decision: "keep", exemption: "integration",
  });
  assertEq(exempt.isError, undefined, "an exemption stands");
  session.result(DelegationContract.TOOL, exempt.details);

  // Past the band, keeping even one unit needs an exemption.
  session.size(1000);
  await assessed(pi, session, {
    ...SPLIT,
    decision: "keep",
    units: [SPLIT.units[0]],
    exemption: "sensitive",
  });
  session.size(50000);
  const grown = await assess(pi, session.ctx(), {
    ...SPLIT, decision: "keep", units: [SPLIT.units[0]],
  });
  assertEq(grown.isError, true, "growth past the band is a size the model must answer");
  assertMatches(grown.content[0].text, /context tokens are in use/);
  const split = await assess(pi, session.ctx(), SPLIT);
  assertEq(split.isError, undefined, "a split past the band is fine");
});

test("a nested call is refused, and the contract is returned once per branch", async () => {
  const { pi } = owner();
  const session = new Session();
  let threw = "";
  try {
    await assess(pi, session.ctx(), SPLIT, "call-1/2");
  } catch (error) {
    threw = error instanceof Error ? error.message : String(error);
  }
  assertMatches(threw, /must be called directly/);

  const first = await assessed(pi, session, SPLIT);
  assertMatches(first.content[0].text, /delegation contract v1/);
  const second = await assessed(pi, session, SPLIT);
  assert(!/delegation contract v1/.test(second.content[0].text),
    "the contract is returned on the first assessment only");
});

test("the off switch, an undeclared tool and a spawned session all admit", async () => {
  const { pi } = owner();
  const session = new Session();
  await withEnv({ PI_COMMS_SPAWN_ID: "spawn-1" }, () => {
    assertEq(pi.gate({ toolName: "bash", input: {} }, session.ctx()), undefined,
      "a unit of a split is not asked again");
  });
  pi.active = ["bash", "read"];
  assertEq(pi.gate({ toolName: "bash", input: {} }, session.ctx()), undefined,
    "an undeclared assessment tool cannot be called, so nothing is blocked");

  const off = owner({ enabled: false });
  assertEq(off.pi.gate({ toolName: "bash", input: {} }, session.ctx()), undefined,
    "the setting disables the gate");
  await withEnv({ PI_DELEGATION_GATE: "off" }, () => {
    assertEq(pi.gate({ toolName: "bash", input: {} }, session.ctx()), undefined,
      "the environment disables the gate");
  });
});

test("the band resolves the environment, then the setting, then the default", async () => {
  const { policy } = owner({ band: 25 });
  assertEq(policy.bandPercent(), 25, "the setting");
  await withEnv({ PI_DELEGATION_BAND_PERCENT: "40" }, () => {
    assertEq(policy.bandPercent(), 40, "the environment wins");
  });
  for (const value of ["", "abc", "-1", "101", "true"]) {
    const { policy: checked } = owner({ band: 25 });
    await withEnv({ PI_DELEGATION_BAND_PERCENT: value }, () => {
      assertEq(checked.bandPercent(), 25, `${JSON.stringify(value)} falls through`);
    });
  }
  const { policy: fresh } = owner();
  assertEq(fresh.bandPercent(), DelegationPolicy.BAND_PERCENT, "the default");
});

test("a unit keeps one agent id, and an uncertain launch keeps it too", async () => {
  const { pi } = owner();
  const session = new Session();
  const first = agentIds(await assessed(pi, session, SPLIT));
  assertEq(first.length, 2, "both units are named");
  assertMatches(first[0], /^one-[0-9a-f]{8}$/, "the id carries the unit and the session");

  // An answer that settled as nothing is not a record: the retry replays it.
  session.spawn({ status: "launching" });
  const again = agentIds(await assessed(pi, session, SPLIT));
  assertEq(again[0], first[0], "the same unit keeps its id");
  assertEq(again[1], first[1], "the same unit keeps its id");

  const other = new Session();
  other.ctx = () => ({ ...(Session.prototype.ctx.call(other) as object),
    sessionManager: { getSessionId: () => "session-b", getBranch: () => other.branch,
      getEntries: () => other.entries } }) as unknown as () => unknown;
  const elsewhere = agentIds(await assessed(pi, other, SPLIT));
  assert(elsewhere[0] !== first[0], "another session mints another id");
});

test("a settled launch makes its unit a reuse, with both calls named", async () => {
  const { pi } = owner();
  const session = new Session();
  const ids = agentIds(await assessed(pi, session, SPLIT));
  session.spawn({
    status: "spawned",
    agent: { agentId: ids[0], nodeId: "node" },
    session: { name: "one-session" },
    created: true,
  });

  const answer = await assessed(pi, session, SPLIT);
  const text = answer.content[0].text as string;
  assertMatches(text, new RegExp(`- one: reuse\\. comms_reach action "open", name "one-session"`),
    "the reuse route names the reach call");
  assertMatches(text, new RegExp(`then comms_send to "${ids[0]}"`), "and the send");
  assertMatches(text, /- two: spawn\./, "a unit with no session is still spawned");
  assertEq(agentIds(answer)[0], ids[0], "a reused unit keeps its id");
});

test("a duplicate launch is refused; a new, unlabelled or failed id passes", async () => {
  const { pi } = owner();
  const session = new Session();
  const ids = agentIds(await assessed(pi, session, SPLIT));
  session.spawn({
    status: "spawned",
    agent: { agentId: ids[0], nodeId: "node" },
    session: { name: "one-session" },
  });

  const duplicate = pi.gate({ toolName: "comms_spawn", input: { agentId: ids[0] } },
    session.ctx());
  assertEq(duplicate?.block, true, "the id already has a session");
  assertMatches(duplicate?.reason ?? "", /already launched by this conversation/);
  assertMatches(duplicate?.reason ?? "", /comms_reach/);
  assertMatches(duplicate?.reason ?? "", /Nothing was launched/);

  assertEq(pi.gate({ toolName: "comms_spawn", input: { agentId: "unheard-of" } },
    session.ctx()), undefined, "a new id launches");
  assertEq(pi.gate({ toolName: "comms_spawn", input: {} }, session.ctx()), undefined,
    "an unlabelled launch launches");
  const failed = agentIds(await assessed(pi, session, SPLIT));
  session.spawn({ status: "failed", agent: { agentId: failed[1], nodeId: "node" } });
  assertEq(pi.gate({ toolName: "comms_spawn", input: { agentId: failed[1] } },
    session.ctx()), undefined, "a failed launch left no session");
  const retried = agentIds(await assessed(pi, session, SPLIT));
  assertMatches(retried[1], /-2$/, "a failed id is replaced");
  assertEq(pi.gate({ toolName: "comms_spawn", input: { agentId: retried[1] } },
    session.ctx()), undefined, "the replacement launches");
});

test("fresh assigns a new id for a session that is gone", async () => {
  const { pi } = owner();
  const session = new Session();
  const ids = agentIds(await assessed(pi, session, SPLIT));
  session.spawn({
    status: "spawned",
    agent: { agentId: ids[0], nodeId: "node" },
    session: { name: "one-session" },
  });
  const answer = await assessed(pi, session, {
    ...SPLIT,
    units: [{ id: "one", work: "first unit", fresh: "the session is gone" }, SPLIT.units[1]],
  });
  const fresh = agentIds(answer)[0];
  assert(fresh !== ids[0], "a fresh unit gets a new id");
  assertMatches(fresh, /-2$/, "numbered after the one it replaces");
  assertEq(pi.gate({ toolName: "comms_spawn", input: { agentId: fresh } }, session.ctx()),
    undefined, "the new id launches");
});

test("launches survive a compaction and a branch moved back", async () => {
  const { pi } = owner();
  const session = new Session();
  const ids = agentIds(await assessed(pi, session, SPLIT));
  session.spawn({
    status: "spawned",
    agent: { agentId: ids[0], nodeId: "node" },
    session: { name: "one-session" },
  });
  session.compaction();
  assertEq(pi.gate({ toolName: "edit", input: {} }, session.ctx())?.block, true,
    "the compaction re-arms the assessment");

  // `/tree` to before the assessment: the receipt is off the branch, the
  // worker it launched is still a process in the world.
  session.branch.length = 0;
  assertEq(pi.gate({ toolName: "edit", input: {} }, session.ctx())?.block, true,
    "the assessment is owed again");
  assertEq(pi.gate({ toolName: "comms_spawn", input: { agentId: ids[0] } },
    session.ctx())?.block, true, "and the launch is still a duplicate");
});

test("keep on a delegated unit needs an exemption, and one unit splits into its session", async () => {
  const { pi } = owner();
  const session = new Session();
  const ids = agentIds(await assessed(pi, session, SPLIT));
  session.spawn({
    status: "spawned",
    agent: { agentId: ids[0], nodeId: "node" },
    session: { name: "one-session" },
  });

  const kept = await assess(pi, session.ctx(), {
    ...SPLIT,
    decision: "keep",
    units: [SPLIT.units[0]],
  });
  assertEq(kept.isError, true, "work already delegated cannot be kept");
  assertMatches(kept.content[0].text, /one already has a session/);
  const exempt = await assess(pi, session.ctx(), {
    ...SPLIT,
    decision: "keep",
    units: [SPLIT.units[0]],
    exemption: "integration",
  });
  assertEq(exempt.isError, undefined, "an integration exemption stands");

  const one = await assess(pi, session.ctx(), { ...SPLIT, units: [SPLIT.units[0]] });
  assertEq(one.isError, undefined, "one unit splits when it already has a session");
});

test("a remote launch names its node, and the unstarted and unlabelled are reported", async () => {
  const { pi } = owner();
  const session = new Session();
  const ids = agentIds(await assessed(pi, session, SPLIT));
  session.spawn({
    status: "spawned",
    agent: { agentId: ids[0], nodeId: "peer" },
    session: { name: "one-session" },
  }, ["spawn", "--at=peer", "dir"]);
  session.spawn({
    status: "spawned",
    agent: { agentId: "ad-hoc", nodeId: "node" },
    session: { name: "ad-hoc-session" },
  });

  const answer = await assessed(pi, session, {
    ...SPLIT,
    units: [SPLIT.units[0]],
  });
  const text = answer.content[0].text as string;
  assertMatches(text, /node "peer"/, "a remote session is reached on its node");
  assertMatches(text, /- never started: two\./, "a unit that never launched is named");
  assertMatches(text, /- also yours: ad-hoc/, "an unlabelled session is offered");
});

test("the off switch and the worker marker disable the reuse gate", async () => {
  const { pi } = owner();
  const session = new Session();
  const ids = agentIds(await assessed(pi, session, SPLIT));
  session.spawn({
    status: "spawned",
    agent: { agentId: ids[0], nodeId: "node" },
    session: { name: "one-session" },
  });
  const call = { toolName: "comms_spawn", input: { agentId: ids[0] } };
  assertEq(pi.gate(call, session.ctx())?.block, true, "refused while enabled");
  await withEnv({ PI_COMMS_SPAWN_ID: "spawn-1" }, () => {
    assertEq(pi.gate(call, session.ctx()), undefined, "a worker launches its own units");
  });
  const off = owner({ enabled: false });
  assertEq(off.pi.gate(call, session.ctx()), undefined, "the setting disables it");
  pi.active = ["bash"];
  assertEq(pi.gate(call, session.ctx()), undefined,
    "an undeclared assessment tool cannot be reached, so nothing is refused");
});
