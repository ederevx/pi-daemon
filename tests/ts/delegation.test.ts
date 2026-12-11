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
import { DelegationCloseNotice } from "../../pi/extensions/delegation/close-notice.ts";
import { DelegationGate } from "../../pi/extensions/delegation/gate.ts";
import { DelegationLedger } from "../../pi/extensions/delegation/ledger.ts";
import { ReuseGate } from "../../pi/extensions/delegation/reuse-gate.ts";
import { DelegationReplacement } from "../../pi/extensions/delegation/replacement.ts";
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

  /** Run one event through its handlers, last answer wins. */
  emit(name: string, event: unknown, ctx: unknown): any {
    const handlers = this.handlers.get(name) ?? [];
    let answer: any;
    for (const handler of handlers) answer = handler(event, ctx) ?? answer;
    return answer;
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
  private seq = 0;
  /** A reading the model window reports; a test that needs none clears it. */
  usage: { tokens: number | null; contextWindow: number; percent: number | null }
    | undefined = { tokens: 1000, contextWindow: 100000, percent: null };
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

  /** Record one entry with an id and its parent on the active branch. */
  append(entry: Record<string, unknown>, onBranch = true,
    parentId: string | null = this.branch.at(-1)?.id ?? null): any {
    const full = { ...entry, id: `e${++this.seq}`, parentId };
    this.entries.push(full);
    if (onBranch) this.branch.push(full);
    return full;
  }

  /** One assistant tool call on the branch, for call-id correlation. */
  callTool(id: string, name: string, args: Record<string, unknown>): any {
    return this.append({ type: "message", message: { role: "assistant",
      content: [{ type: "toolCall", id, name, arguments: args }] } });
  }

  /** One tool result, on the file and on the branch. */
  result(toolName: string, details: unknown, isError = false): void {
    this.append({
      type: "message",
      message: { role: "toolResult", toolName, isError, details },
    });
  }

  /** A receipt as the assessment tool records it. */
  receipt(receipt: Record<string, unknown>): void {
    this.result(DelegationContract.TOOL, { receipt });
  }

  /** A launch answer as the comms tool records it. */
  spawn(answer: Record<string, unknown>, argv: string[] = ["spawn"],
    callId?: string): void {
    const full = { parent: { agentId: "parent" }, ...answer };
    this.append({
      type: "message",
      message: { role: "toolResult", toolName: "comms_spawn",
        ...(callId ? { toolCallId: callId } : {}), details: { answer: full, argv } },
    });
  }

  /** One worker report, as comms records a received envelope. */
  report(agentId: string, kind = "report", messageId = "m-1",
    nodeId?: string, toAgentId = "parent", toNodeId?: string): void {
    const entry = {
      type: "custom",
      customType: "pi-agent-comms-log",
      data: {
        direction: "received",
        kind,
        messageId,
        from: { agentId, ...(nodeId ? { nodeId } : {}) },
        to: { agentId: toAgentId, ...(toNodeId !== undefined
          ? { nodeId: toNodeId } : {}) },
        payload: "done",
      },
    };
    this.append(entry);
  }

  /** One session_stop call and its result, correlated by tool call id. */
  stop(name: string, ended = true, failure?: string, callId = "stop-1"): void {
    this.callTool(callId, "session_stop", { name });
    this.append({
      type: "message",
      message: {
        role: "toolResult",
        toolName: "session_stop",
        toolCallId: callId,
        isError: failure !== undefined,
        details: failure !== undefined
          ? { ok: false, error: failure, response: { message: "refused" } }
          : { ok: true, name, ended },
      },
    });
  }

  /** A reach with only a selector, as an open by file records it. */
  reachBySelector(answer: Record<string, unknown>, action = "open"): void {
    this.result("comms_reach", { answer, command: "comms_reach",
      argv: ["session", action], exitCode: 0, reach: { action } });
  }

  /** One session inspection, as comms_reach records it. */
  reach(answer: Record<string, unknown>, action = "inspect",
    name = "one-session", node?: string, isError = false,
    error?: string): void {
    this.result("comms_reach", {
      answer, command: "comms_reach", argv: ["session", action], exitCode: 0,
      reach: { action, name, ...(node ? { node } : {}),
        ...(error ? { error } : {}) },
    }, isError);
  }

  compaction(): void {
    this.append({ type: "compaction" });
  }
}

interface Options {
  band?: number;
  large?: number;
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
        largePercent: options.large ?? 0,
      },
    }),
  };
  const policy = new DelegationPolicy(store);
  const ledger = new DelegationLedger();
  const sizer = new TaskSizer(policy);
  const contract = new DelegationContract();
  new PreDelegationTool(ledger, sizer, contract).register(pi);
  new DelegationGate(policy, ledger, sizer, contract).register(pi);
  new ReuseGate(policy, contract, ledger, sizer).register(pi);
  new DelegationCloseNotice(policy).register(pi);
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
  units: [
    { id: "one", work: "first unit", after: [] },
    { id: "two", work: "second unit", after: [] },
  ],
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

test("the schema offers what the rules require", () => {
  const { pi } = owner();
  const tool = pi.tools.get(DelegationContract.TOOL);
  assert(tool, "the tool is registered");
  const unit = tool.parameters.properties.units.items;
  assertEq(JSON.stringify(unit.properties.fresh.anyOf
    .map((one: any) => one.const)), JSON.stringify([...DelegationReplacement.REASONS]),
  "fresh lists exactly the reasons a recorded session may be left");
  assertEq(unit.properties.independenceReason.type, "string",
    "the reason is a string");
  assertEq(unit.properties.independenceReason.minLength, 1,
    "and an empty reason is refused");
  for (const name of ["fresh", "independenceReason"]) {
    assert(!unit.required.includes(name), `${name} is optional`);
  }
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
  errored.result(DelegationContract.TOOL,
    { receipt: { ...SPLIT, version: DelegationContract.VERSION } }, true);
  assertEq(pi.gate({ toolName: "edit", input: {} }, errored.ctx())?.block, true,
    "an errored result records nothing");

  const older = new Session();
  older.receipt({ ...SPLIT, version: 0 });
  assertEq(pi.gate({ toolName: "edit", input: {} }, older.ctx())?.block, true,
    "an older version stops counting");

  const other = new Session();
  other.receipt({ ...SPLIT, version: DelegationContract.VERSION });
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
  assertMatches(decision?.reason ?? "", /1000 of 100000/);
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
  session.size(1000);

  const one = await assess(pi, session.ctx(), { ...SPLIT, units: [SPLIT.units[0]] });
  assertEq(one.isError, true, "a split of one unit is refused");
  assertMatches(one.content[0].text, /two or more units/);

  const repeated = await assess(pi, session.ctx(), {
    ...SPLIT,
    units: [
      { id: "one", work: "a", after: [] },
      { id: "one", work: "b", after: [] },
    ],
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
  assertMatches(first.content[0].text, /delegation contract v\d+/);
  const second = await assessed(pi, session, SPLIT);
  assert(!/delegation contract v\d+/.test(second.content[0].text),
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

test("a launch needs the id an accepted split assigned", async () => {
  const { pi } = owner();
  const session = new Session();
  const before = pi.gate({ toolName: "comms_spawn", input: { agentId: "one-00000000" } },
    session.ctx());
  assertEq(before?.block, true, "no assessment, no launch");
  assertMatches(before?.reason ?? "", /not a unit of an accepted split/);
  assertMatches(before?.reason ?? "", /Nothing was launched/);

  const ids = agentIds(await assessed(pi, session, SPLIT));
  assertEq(pi.gate({ toolName: "comms_spawn", input: { agentId: ids[0] } },
    session.ctx()), undefined, "the id the split assigned launches");
  const unassigned = pi.gate({ toolName: "comms_spawn", input: { agentId: "unheard-of" } },
    session.ctx());
  assertEq(unassigned?.block, true, "an id no receipt assigned does not");
  assertEq(pi.gate({ toolName: "comms_spawn", input: {} }, session.ctx()), undefined,
    "an unlabelled launch is the comms tool's own refusal");

  const kept = await assessed(pi, session, {
    ...SPLIT, decision: "keep", units: [SPLIT.units[0]], exemption: "explicit-instructions",
  });
  assertEq(kept.isError, undefined, "the task is kept instead");
  assertEq(pi.gate({ toolName: "comms_spawn", input: { agentId: ids[0] } }, session.ctx())?.block,
    true, "a keep assigns no unit, so nothing new launches");

  session.compaction();
  const stale = pi.gate({ toolName: "comms_spawn", input: { agentId: ids[0] } }, session.ctx());
  assertEq(stale?.block, true, "an outgrown receipt admits no launch either");
  assertMatches(stale?.reason ?? "", /no longer covers the work/);
});

test("a duplicate launch is refused; a failed id is replaced", async () => {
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

  session.spawn({ status: "failed", agent: { agentId: ids[1], nodeId: "node" } });
  const retried = agentIds(await assessed(pi, session, SPLIT));
  assertMatches(retried[1], /-2$/, "a failed id is replaced");
  assertEq(pi.gate({ toolName: "comms_spawn", input: { agentId: retried[1] } },
    session.ctx()), undefined, "the replacement launches");
  assertEq(pi.gate({ toolName: "comms_spawn", input: { agentId: ids[1] } },
    session.ctx())?.block, true, "the id it replaced is no longer assigned");
});

test("fresh replaces the id only under the evidence it names", async () => {
  const { pi } = owner();
  const session = new Session();
  const ids = agentIds(await assessed(pi, session, SPLIT));
  session.spawn({
    status: "spawned",
    agent: { agentId: ids[0], nodeId: "node" },
    session: { name: "one-session" },
  });
  session.reach(inspection("inactive", "absent"));
  const answer = await assessed(pi, session, {
    ...SPLIT,
    units: [
      { id: "one", work: "first unit", after: [], fresh: "gone" },
      SPLIT.units[1],
    ],
  });
  const fresh = agentIds(answer)[0];
  assert(fresh !== ids[0], "a fresh unit gets a new id");
  assertMatches(fresh, /-2$/, "numbered after the one it replaces");
  assertEq(pi.gate({ toolName: "comms_spawn", input: { agentId: fresh } }, session.ctx()),
    undefined, "the new id launches");
});

const inspection = (run: string, conversation: string, node = "node") => ({
  kind: "session-inspection",
  name: "one-session",
  nodeId: node,
  run,
  conversation,
});

test("fresh: gone needs an inspection that found no run and no conversation", async () => {
  const { pi } = owner();
  const session = new Session();
  const ids = agentIds(await assessed(pi, session, SPLIT));
  session.spawn({
    status: "spawned",
    agent: { agentId: ids[0], nodeId: "node" },
    session: { name: "one-session" },
  });
  const gone = { ...SPLIT, units: [
    { id: "one", work: "first unit", after: [], fresh: "gone" as const },
    SPLIT.units[1],
  ] };

  const unproven = await assess(pi, session.ctx(), gone);
  assertEq(unproven.isError, true, "a claim without evidence is refused");
  assertMatches(unproven.content[0].text, /no inspection after its launch/);
  assertMatches(unproven.content[0].text, /name "one-session"/);

  session.reach(inspection("live", "present"));
  const live = await assess(pi, session.ctx(), gone);
  assertEq(live.isError, true, "a live run and its conversation are no absence");

  session.reach(inspection("inactive", "present"));
  const resumable = await assess(pi, session.ctx(), gone);
  assertEq(resumable.isError, true, "a conversation left to resume is no absence");

  session.reach(inspection("inactive", "absent"));
  const proven = await assessed(pi, session, gone);
  const fresh = agentIds(proven)[0];
  assert(fresh !== ids[0], "a proven-gone unit gets a new id");
  assertEq(proven.details?.receipt?.units?.[0]?.fresh, "gone", "the reason is kept");

  session.reach(inspection("live", "present"));
  const again = await assess(pi, session.ctx(), gone);
  assertEq(again.isError, true, "a newer positive result withdraws the absence");
});

test("only this node's fresh inspection proves a session gone", async () => {
  const { pi } = owner();
  const gone = { ...SPLIT, units: [
    { id: "one", work: "first unit", after: [], fresh: "gone" as const },
    SPLIT.units[1],
  ] };
  const launched = async (node = "node") => {
    const session = new Session();
    const ids = agentIds(await assessed(pi, session, SPLIT));
    session.spawn({
      status: "spawned",
      agent: { agentId: ids[0], nodeId: node },
      session: { name: "one-session" },
    });
    return session;
  };

  const remote = await launched();
  remote.reach({ ...inspection("inactive", "absent"), nodeId: "peer" },
    "inspect", "one-session", "peer");
  assertEq((await assess(pi, remote.ctx(), gone)).isError, true,
    "an absence another node reported is not this launch's absence");

  const failed = await launched();
  failed.reach(inspection("inactive", "absent"));
  failed.reach(undefined, "inspect", "one-session", undefined, true);
  const rechecked = await assess(pi, failed.ctx(), gone);
  assertEq(rechecked.isError, true, "a failed recheck withdraws the absence");
  assertMatches(rechecked.content[0].text, /no inspection after its launch/);

  const reopened = await launched();
  reopened.reach(inspection("inactive", "absent"));
  reopened.reach(undefined, "open");
  assertEq((await assess(pi, reopened.ctx(), gone)).isError, true,
    "an open may have revived it, so the absence stops counting");
});

test("a reach by the other spelling withdraws the absence", async () => {
  const { pi } = owner();
  const gone = { ...SPLIT, units: [
    { id: "one", work: "first unit", after: [], fresh: "gone" as const },
    SPLIT.units[1],
  ] };
  const launched = async (node = "node") => {
    const session = new Session();
    const ids = agentIds(await assessed(pi, session, SPLIT));
    session.spawn({
      status: "spawned",
      agent: { agentId: ids[0], nodeId: node },
      session: { name: "one-session" },
    });
    return session;
  };

  const alias = await launched();
  alias.reach(inspection("inactive", "absent"));
  alias.reach(undefined, "inspect", "pi-one-session", undefined, true);
  assertEq((await assess(pi, alias.ctx(), gone)).isError, true,
    "the alias names the same session, so its failure withdraws the absence");

  const reopened = await launched();
  reopened.reach(inspection("inactive", "absent"));
  reopened.reach({ name: "one-session", status: "ok" }, "open");
  assertEq((await assess(pi, reopened.ctx(), gone)).isError, true,
    "an open names the session it revived, and that absence stops counting");

  const byFile = await launched();
  byFile.reach(inspection("inactive", "absent"));
  byFile.reachBySelector({ name: "one-session", nodeId: "node",
    status: "ok" });
  assertEq((await assess(pi, byFile.ctx(), gone)).isError, true,
    "an open by file names the session in its answer alone");

  const scoped = await launched("worker");
  scoped.reach(inspection("inactive", "absent", "worker"));
  assertEq((await assess(pi, scoped.ctx(), gone)).isError, undefined,
    "the worker's own inspection authorizes its launch");
  scoped.reachBySelector({ name: "one-session", nodeId: "node",
    status: "ok" });
  assertEq((await assess(pi, scoped.ctx(), gone)).isError, undefined,
    "the worker's absence survives an open that answered for node");
});

test("an inspection before the launch proves nothing", async () => {
  const { pi } = owner();
  const session = new Session();
  session.reach(inspection("inactive", "absent"));
  const ids = agentIds(await assessed(pi, session, SPLIT));
  session.spawn({
    status: "spawned",
    agent: { agentId: ids[0], nodeId: "node" },
    session: { name: "one-session" },
  });
  const early = await assess(pi, session.ctx(), { ...SPLIT, units: [
    { id: "one", work: "first unit", after: [], fresh: "gone" as const },
    SPLIT.units[1],
  ] });
  assertEq(early.isError, true, "evidence older than the launch does not count");
});

test("an independent audit replaces a reachable session only with its reason", async () => {
  const { pi } = owner();
  const session = new Session();
  const ids = agentIds(await assessed(pi, session, SPLIT));
  session.spawn({
    status: "spawned",
    agent: { agentId: ids[0], nodeId: "node" },
    session: { name: "one-session" },
  });

  const bare = await assess(pi, session.ctx(), { ...SPLIT, units: [
    { id: "one", work: "first unit", after: [], fresh: "independent-audit" as const },
    SPLIT.units[1],
  ] });
  assertEq(bare.isError, true, "the reason is required");
  assertMatches(bare.content[0].text, /needs independenceReason/);

  const stray = await assess(pi, session.ctx(), { ...SPLIT, units: [
    { id: "one", work: "first unit", after: [], independenceReason: "audit" },
    SPLIT.units[1],
  ] });
  assertEq(stray.isError, true, "a reason without fresh is refused");

  const declared = await assessed(pi, session, { ...SPLIT, units: [
    { id: "one", work: "first unit", after: [], fresh: "independent-audit" as const,
      independenceReason: "the audit must not read the session it audits" },
    SPLIT.units[1],
  ] });
  const fresh = agentIds(declared)[0];
  assert(fresh !== ids[0], "an independent audit gets its own id");
  assertEq(declared.details?.receipt?.units?.[0]?.independenceReason,
    "the audit must not read the session it audits", "the reason is kept");
});

test("one independent audit launches at any size", async () => {
  const { pi } = owner({ large: 25 });
  const session = new Session();
  session.size(1000);
  const audit = {
    acknowledge: true,
    decision: "split",
    units: [{ id: "audit", work: "audit the change", after: [],
      fresh: "independent-audit",
      independenceReason: "the audit must not learn what the change set out " +
        "to prove" }],
    reason: "one independent audit",
  };
  const accepted = await assessed(pi, session, audit);
  assertEq(accepted.details.receipt.units.length, 1, "one unit is the split");
  const [id] = agentIds(accepted);
  assert(typeof id === "string" && id.trim().length > 0,
    "the audit split assigns a nonempty agent id");
  assertEq(pi.gate({ toolName: "comms_spawn", input: { agentId: id } },
    session.ctx()), undefined, "the audit's id launches");
  assertMatches(pi.gate({ toolName: "comms_spawn",
    input: { agentId: "my-auditor" } }, session.ctx())?.reason ?? "",
  /independent-audit/);

  const bare = await assess(pi, session.ctx(), { ...audit, units: [
    { ...audit.units[0], independenceReason: undefined }] });
  assertEq(bare.isError, true, "an audit needs its independence reason");

  const waiting = await assess(pi, session.ctx(), { ...audit, units: [
    { ...audit.units[0], after: ["x"] }] });
  assertEq(waiting.isError, true, "a unit that waits is no split of one");

  const gone = await assess(pi, session.ctx(), { ...audit, units: [
    { ...audit.units[0], fresh: "gone" }] });
  assertEq(gone.isError, true, "a gone claim is no independent audit");

  const two = await assess(pi, session.ctx(), { ...audit, units: [
    audit.units[0], SPLIT.units[1]] });
  assertEq(two.isError, true, "two units still need a large task");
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

test("a compaction after a receipt carries the catalogue again", async () => {
  const { pi } = owner();
  const session = new Session();
  session.size(1000);
  const first = await assessed(pi, session, SPLIT);
  assertMatches(first.content[0].text, /delegation contract v/, "the first call explains");
  const again = await assessed(pi, session, SPLIT);
  assert(!/delegation contract v/.test(again.content[0].text),
    "a second call on the same terms stays short");
  session.compaction();
  const after = await assessed(pi, session, SPLIT);
  assertMatches(after.content[0].text, /delegation contract v/,
    "a compaction makes the terms worth reading again");
});

test("indivisible covers one unit past the band, and never two or a session", async () => {
  const { pi } = owner({ band: 10 });
  const session = new Session();
  session.size(1000);
  const ids = agentIds(await assessed(pi, session, SPLIT));
  session.size(11000); // Grown the whole band since the receipt.

  const one = await assess(pi, session.ctx(), {
    ...SPLIT,
    decision: "keep",
    units: [SPLIT.units[0]],
    exemption: "indivisible",
  });
  assertEq(one.isError, undefined, "one unit that cannot be split may be kept");

  const two = await assess(pi, session.ctx(), {
    ...SPLIT,
    decision: "keep",
    exemption: "indivisible",
  });
  assertEq(two.isError, true, "two independent units are split, not kept");
  assertMatches(two.content[0].text, /you named 2 independent units/);

  session.spawn({
    status: "spawned",
    agent: { agentId: ids[0], nodeId: "node" },
    session: { name: "one-session" },
  });
  const held = await assess(pi, session.ctx(), {
    ...SPLIT,
    decision: "keep",
    units: [SPLIT.units[0]],
    exemption: "indivisible",
  });
  assertEq(held.isError, true, "a unit that already has a session is reused");
  assertMatches(held.content[0].text, /one already has a session/);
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

test("a small task may not split, and may be kept", async () => {
  const { pi } = owner({ large: 25 });
  const session = new Session();
  session.size(24999);
  const split = await assess(pi, session.ctx(), SPLIT);
  assertEq(split.isError, true, "a small task is not split");
  assertMatches(split.content[0].text, /too small to split/);
  assertMatches(split.content[0].text, /25% of the window/);
  assertEq(session.branch.length, 0, "a refused assessment records nothing");

  const kept = await assess(pi, session.ctx(), { ...SPLIT, decision: "keep" });
  assertEq(kept.isError, undefined, "the same units may be kept");
});

test("a first assessment at the threshold may split", async () => {
  const { pi } = owner({ large: 25 });
  const session = new Session();
  session.size(25000);
  const ids = agentIds(await assessed(pi, session, SPLIT));
  assertEq(ids.length, 2, "two agents start");
});

test("an unmeasurable task is not split, and may be kept", async () => {
  const { pi } = owner({ large: 25 });
  for (const unreadable of [
    (session: Session) => { session.usage = undefined; },
    (session: Session) => { session.usage = { tokens: null, contextWindow: 100000, percent: null }; },
    (session: Session) => { session.throwing = true; },
    (session: Session) => { session.usage = { tokens: Number.NaN, contextWindow: 100000, percent: null }; },
    (session: Session) => {
      session.usage = { tokens: Number.POSITIVE_INFINITY, contextWindow: 100000, percent: null };
    },
    (session: Session) => { session.usage = { tokens: -1, contextWindow: 100000, percent: null }; },
    (session: Session) => {
      session.usage = { tokens: 1000, contextWindow: Number.POSITIVE_INFINITY, percent: null };
    },
  ]) {
    const session = new Session();
    unreadable(session);
    const split = await assess(pi, session.ctx(), SPLIT);
    assertEq(split.isError, true, "a split needs a measured size");
    assertMatches(split.content[0].text, /a split needs the task's measured size/);
    assertMatches(split.content[0].text, /context usage is unavailable/);
    assertEq(split.details?.receipt, undefined, "a refused assessment records nothing");
    const kept = await assess(pi, session.ctx(), { ...SPLIT, decision: "keep" });
    assertEq(kept.isError, undefined, "and never refuses keep");
  }
});

test("a receipt taken without a reading re-arms at the first reading", async () => {
  const { pi } = owner({ band: 0, large: 25 });
  const session = new Session();
  session.usage = undefined;
  await assessed(pi, session, { ...SPLIT, decision: "keep", units: [SPLIT.units[0]],
    exemption: "indivisible" });
  assertEq(pi.gate({ toolName: "edit", input: {} }, session.ctx()), undefined,
    "work goes on while the size is unmeasurable");

  session.size(50000);
  assertEq(pi.gate({ toolName: "edit", input: {} }, session.ctx())?.block, true,
    "the first reading re-arms the assessment it never had");
  const again = await assessed(pi, session, { ...SPLIT, decision: "keep",
    units: [SPLIT.units[0]], exemption: "indivisible" });
  assertEq(again.details?.receipt?.reading?.tokens, 50000, "the new receipt holds a baseline");
  assertEq(pi.gate({ toolName: "edit", input: {} }, session.ctx()), undefined,
    "and covers the work");
});

test("a split of dependent units is refused", async () => {
  const { pi } = owner({ large: 25 });
  const session = new Session();
  session.size(50000);
  const dependent = await assess(pi, session.ctx(), {
    ...SPLIT,
    units: [SPLIT.units[0], { id: "two", work: "second unit", after: ["one"] }],
  });
  assertEq(dependent.isError, true, "a unit that waits is not parallel work");
  assertMatches(dependent.content[0].text, /run at the same time/);

  const mixed = await assess(pi, session.ctx(), {
    ...SPLIT,
    units: [
      SPLIT.units[0],
      SPLIT.units[1],
      { id: "three", work: "third unit", after: ["one"] },
    ],
  });
  assertEq(mixed.isError, true, "one waiting unit spoils the whole split");

  const ready = await assess(pi, session.ctx(), SPLIT);
  assertEq(ready.isError, undefined, "the units that can start now are a split");
});

test("a large task with parallel units is not kept", async () => {
  const { pi } = owner({ large: 25 });
  const session = new Session();
  session.size(50000);
  const kept = await assess(pi, session.ctx(), { ...SPLIT, decision: "keep" });
  assertEq(kept.isError, true, "a large parallel task is split");
  assertMatches(kept.content[0].text, /you named 2 independent units/);
  const exempt = await assess(pi, session.ctx(), {
    ...SPLIT, decision: "keep", exemption: "integration",
  });
  assertEq(exempt.isError, undefined, "unless an exemption applies");
});

test("growth short of large re-arms the gate but keeps freely", async () => {
  const { pi } = owner({ band: 10, large: 25 });
  const session = new Session();
  session.size(1000);
  await assessed(pi, session, { ...SPLIT, decision: "keep", units: [SPLIT.units[0]] });
  session.size(15000);
  assertEq(pi.gate({ toolName: "edit", input: {} }, session.ctx())?.block, true,
    "past the band the gate asks again");
  const kept = await assess(pi, session.ctx(), {
    ...SPLIT, decision: "keep", units: [SPLIT.units[0]],
  });
  assertEq(kept.isError, undefined, "a task short of large is kept without an exemption");
  const split = await assess(pi, session.ctx(), SPLIT);
  assertEq(split.isError, true, "and is still too small to split");
});

test("a large outgrown task with one unit needs an exemption", async () => {
  const { pi } = owner({ band: 10, large: 25 });
  const session = new Session();
  session.size(1000);
  await assessed(pi, session, { ...SPLIT, decision: "keep", units: [SPLIT.units[0]] });
  session.size(50000);
  const kept = await assess(pi, session.ctx(), {
    ...SPLIT, decision: "keep", units: [SPLIT.units[0]],
  });
  assertEq(kept.isError, true, "a large task that outgrew its assessment is not kept");
  const exempt = await assess(pi, session.ctx(), {
    ...SPLIT, decision: "keep", units: [SPLIT.units[0]], exemption: "indivisible",
  });
  assertEq(exempt.isError, undefined, "one unit that cannot be split is exempt");
});

test("a compaction re-arms without making the task large", async () => {
  const { pi } = owner({ large: 25 });
  const session = new Session();
  session.size(50000);
  await assessed(pi, session, SPLIT);
  session.compaction();
  session.size(5000);
  assertEq(pi.gate({ toolName: "edit", input: {} }, session.ctx())?.block, true,
    "the compaction re-arms the assessment");
  const split = await assess(pi, session.ctx(), SPLIT);
  assertEq(split.isError, true, "but a later small reading is no split");
  assertMatches(split.content[0].text, /too small to split/);
  const kept = await assess(pi, session.ctx(), { ...SPLIT, decision: "keep" });
  assertEq(kept.isError, undefined, "and may be kept");
});

test("an unreadable size after a compaction is still no split", async () => {
  const { pi } = owner({ large: 25 });
  const session = new Session();
  session.size(50000);
  await assessed(pi, session, SPLIT);
  session.compaction();
  session.usage = undefined;
  const split = await assess(pi, session.ctx(), SPLIT);
  assertEq(split.isError, true, "a compaction is not a measurement");
  assertMatches(split.content[0].text, /a split needs the task's measured size/);
});

test("the size threshold resolves the environment, then the setting, then the default", async () => {
  const { policy } = owner({ large: 30 });
  assertEq(policy.largePercent(), 30, "the setting");
  await withEnv({ PI_DELEGATION_LARGE_PERCENT: "40" }, () => {
    assertEq(policy.largePercent(), 40, "the environment wins");
  });
  for (const value of ["", "abc", "-1", "101", "true"]) {
    const { policy: checked } = owner({ large: 30 });
    await withEnv({ PI_DELEGATION_LARGE_PERCENT: value }, () => {
      assertEq(checked.largePercent(), 30, `${JSON.stringify(value)} falls through`);
    });
  }
  const bare = new DelegationPolicy({ section: () => ({}) });
  await withEnv({ PI_DELEGATION_LARGE_PERCENT: "" }, () => {
    assertEq(bare.largePercent(), DelegationPolicy.LARGE_PERCENT, "the default");
  });
});

test("a size threshold of 0 counts every measured task as large", async () => {
  const { pi } = owner({ large: 0 });
  const session = new Session();
  session.size(1);
  const split = await assess(pi, session.ctx(), SPLIT);
  assertEq(split.isError, undefined, "even one token is large enough");
  const kept = await assess(pi, session.ctx(), { ...SPLIT, decision: "keep" });
  assertEq(kept.isError, true, "so two parallel units are split");
});

test("an inspection off the branch proves nothing", async () => {
  const { pi } = owner();
  const session = new Session();
  const ids = agentIds(await assessed(pi, session, SPLIT));
  session.spawn({
    status: "spawned",
    agent: { agentId: ids[0], nodeId: "node" },
    session: { name: "one-session" },
  });
  session.reach(inspection("inactive", "absent"));
  session.branch.pop(); // Still in the file, no longer on this branch.
  const claim = await assess(pi, session.ctx(), { ...SPLIT, units: [
    { id: "one", work: "first unit", after: [], fresh: "gone" },
    SPLIT.units[1],
  ] });
  assertEq(claim.isError, true, "another branch's evidence does not count");
});

test("a launch on an unknown node cannot be proved gone", async () => {
  const { pi } = owner();
  const session = new Session();
  const ids = agentIds(await assessed(pi, session, SPLIT));
  session.spawn({
    status: "spawned",
    agent: { agentId: ids[0] },
    session: { name: "one-session" },
  });
  session.reach({ ...inspection("inactive", "absent"), nodeId: undefined });
  const claim = await assess(pi, session.ctx(), { ...SPLIT, units: [
    { id: "one", work: "first unit", after: [], fresh: "gone" },
    SPLIT.units[1],
  ] });
  assertEq(claim.isError, true, "two unknown nodes are not the same node");
});

test("an older version's receipt stops counting but keeps its ids", async () => {
  const { pi } = owner();
  const session = new Session();
  session.receipt({ ...SPLIT, version: 0, units: [
    { id: "one", work: "first unit", agentId: "one-legacy" },
  ] });
  const answer = await assessed(pi, session, SPLIT);
  assertEq(agentIds(answer)[0], "one-legacy", "the unit keeps its id");
  assertMatches(answer.content[0].text, /delegation contract v/,
    "the terms are read again");
});

test("routes list assignments, then other sessions, then the never started", async () => {
  const { pi } = owner();
  const session = new Session();
  const ids = agentIds(await assessed(pi, session, SPLIT));
  for (const agentId of [ids[0], "ad-hoc"]) {
    session.spawn({
      status: "spawned",
      agent: { agentId, nodeId: "node" },
      session: { name: `${agentId}-session` },
    });
  }
  const answer = await assessed(pi, session, { ...SPLIT, units: [
    SPLIT.units[0],
    { id: "four", work: "fourth unit", after: [] },
  ] });
  assertMatches(answer.content[0].text,
    /Sessions:\n- one: reuse\.[^\n]*\n- four: spawn\.[^\n]*\n- also yours: ad-hoc\.\n- never started: two\./);
});

/** One completed turn boundary, with the drafts it returns persisted. */
function boundary(pi: MockPi, session: Session): any {
  const answer = pi.emit("turn_end", {
    type: "turn_end", turnIndex: 1, outcome: "completed",
    entries: [], continue: false,
  }, session.ctx());
  for (const entry of answer?.entries ?? []) {
    session.entries.push(entry);
    session.branch.push(entry);
  }
  return answer;
}

test("a reported launch earns one close notice and the close silences it", async () => {
  const { pi } = owner();
  const session = new Session();
  const answer = await assessed(pi, session, SPLIT);
  const [one, two] = agentIds(answer);
  session.spawn({ status: "spawned", agent: { agentId: one, nodeId: "local" },
    parent: { agentId: "parent", nodeId: "local" }, session: { name: one } });
  session.spawn({ status: "spawned", agent: { agentId: two, nodeId: "local" },
    session: { name: two } });
  session.report(one, "report", "m-0", undefined, "stranger");
  assertEq(boundary(pi, session), undefined,
    "a report addressed elsewhere earns no notice");
  session.report(one, "report", "m-wrong-node", "local", "parent", "elsewhere");
  assertEq(boundary(pi, session), undefined,
    "a report addressed to another node earns no notice");
  session.report(one, "report", "m-1", "local", "parent", "");

  const first = boundary(pi, session);
  assertEq(first?.entries?.length, 1, "one notice for the reported launch");
  assertEq(first?.continue, true, "the notice asks for a continuation");
  assertMatches(first.entries[0].content, /session_stop \{"name":/);
  assertMatches(first.entries[0].content, new RegExp(one), "names the agent");
  assertEq(boundary(pi, session), undefined, "the persisted notice never repeats");

  session.stop(one);
  assertEq(boundary(pi, session), undefined, "the close silences the notice");
});

test("a report after a confirmed close reopens the launch and is noticed once", async () => {
  const { pi } = owner();
  const session = new Session();
  const answer = await assessed(pi, session, SPLIT);
  const [one] = agentIds(answer);
  session.spawn({ status: "spawned", agent: { agentId: one, nodeId: "local" },
    session: { name: one } });
  session.report(one, "report", "m-1");
  assertEq(boundary(pi, session)?.entries?.length, 1, "the first report is noticed");

  session.stop(one);
  assertEq(boundary(pi, session), undefined, "the close silences it");

  session.report(one, "report", "m-2");
  assertEq(boundary(pi, session)?.entries?.length, 1,
    "the reopened launch earns its own notice");
  assertEq(boundary(pi, session), undefined, "and that notice never repeats");
});

test("a spawned parent owes its launches a close without a receipt", async () => {
  const { pi } = owner();
  const session = new Session();
  for (const agentId of ["child", "open-child"]) {
    session.spawn({ status: "spawned", agent: { agentId, nodeId: "local" },
      session: { name: agentId } });
  }
  session.report("child");
  await withEnv({ PI_COMMS_SPAWN_ID: "spawn-1" }, () => {
    assertEq(boundary(pi, session)?.entries?.length, 1, "the report is noticed");
    assertEq(boundary(pi, session), undefined, "once");
    assert(pi.gate({ toolName: "comms_send", input: { to: "child" } },
      session.ctx())?.block, "a continuation waits for the close");
    assertEq(pi.gate({ toolName: "comms_send", input: { to: "open-child" } },
      session.ctx()), undefined, "an unreported launch is untouched");
    assertEq(pi.gate({ toolName: "comms_spawn", input: { agentId: "other" } },
      session.ctx()), undefined, "a new launch stays possible");
    session.stop("child");
    assertEq(pi.gate({ toolName: "comms_send", input: { to: "child" } },
      session.ctx()), undefined, "the close settles it");
  });
});

test("an unclosed reported launch unsettles the unit and blocks its reuse", async () => {
  const { pi } = owner();
  const session = new Session();
  const answer = await assessed(pi, session, SPLIT);
  const [one] = agentIds(answer);
  session.spawn({ status: "spawned", agent: { agentId: one, nodeId: "local" },
    session: { name: one } });
  session.report(one);

  const again = await assess(pi, session.ctx(), SPLIT);
  assert(again.isError, "re-assessment is refused while the close is open");
  assertMatches(again.content[0].text, /session_stop \{"name":/);
  assertMatches(again.content[0].text, new RegExp(one));

  const kept = await assess(pi, session.ctx(), {
    ...SPLIT, decision: "keep", exemption: "indivisible",
    units: [{ id: "one", work: "first unit", after: [] }],
  });
  assert(kept.isError, "an exemption does not discharge a reported run");

  const spawn = pi.gate({ toolName: "comms_spawn", input: { agentId: one } },
    session.ctx());
  assert(spawn?.block, "the same unit cannot relaunch before its close");
  assertMatches(String(spawn.reason), /session_stop/);
  assert(pi.gate({ toolName: "comms_send", input: { to: one } },
    session.ctx())?.block, "a continuation waits for the close");
  assert(pi.gate({ toolName: "comms_reach",
    input: { action: "open", name: one } }, session.ctx())?.block,
  "reopening a reported launch waits for the close");
  assertEq(pi.gate({ toolName: "comms_ack", input: {} }, session.ctx()),
    undefined, "the report stays acknowledgeable");
  assertEq(pi.gate({ toolName: "session_stop", input: { name: one } },
    session.ctx()), undefined, "the close stays reachable");
  assertEq(pi.gate({ toolName: "comms_send", input: { to: "someone-else" } },
    session.ctx()), undefined, "other mail is untouched");
});

test("a pending stop stays open and a refusal names why", async () => {
  const { pi } = owner();
  const session = new Session();
  const answer = await assessed(pi, session, SPLIT);
  const [one] = agentIds(answer);
  session.spawn({ status: "spawned", agent: { agentId: one, nodeId: "local" },
    session: { name: one } });
  session.report(one);
  assertEq(boundary(pi, session)?.entries?.length, 1, "one notice first");
  session.stop(one, false);
  let refused = await assess(pi, session.ctx(), SPLIT);
  assert(refused.isError, "a queued stop does not settle the unit");
  assertMatches(refused.content[0].text, /Repeat the same call/);

  session.stop(one, false, "own-session", "stop-2");
  refused = await assess(pi, session.ctx(), SPLIT);
  assert(refused.isError, "a refused stop keeps the unit open");
  assertMatches(refused.content[0].text, /own-session: refused/);
  assertEq(boundary(pi, session), undefined, "no second notice");
});

test("a stop for a record that is gone settles the launch", async () => {
  const { pi } = owner();
  const local = new Session();
  const [one] = agentIds(await assessed(pi, local, SPLIT));
  local.spawn({ status: "spawned", agent: { agentId: one, nodeId: "local" },
    session: { name: one } });
  local.report(one);
  local.stop(one, false, "no-session");
  const settled = await assess(pi, local.ctx(), SPLIT);
  assert(!settled.isError, "a name with no record has no run left to end");

  const peer = new Session();
  const [far] = agentIds(await assessed(pi, peer, SPLIT));
  peer.spawn({ status: "spawned", agent: { agentId: far, nodeId: "peer" },
    session: { name: far } }, ["--at=peer", "spawn"]);
  peer.report(far, "report", "m-1", "peer");
  peer.reach({}, "stop", far, "peer", true, "no-session");
  const closed = await assess(pi, peer.ctx(), SPLIT);
  assert(!closed.isError, "the peer's own no-session settles it too");

  const failing = new Session();
  const [lost] = agentIds(await assessed(pi, failing, SPLIT));
  failing.spawn({ status: "spawned", agent: { agentId: lost, nodeId: "peer" },
    session: { name: lost } }, ["--at=peer", "spawn"]);
  failing.report(lost, "report", "m-1", "peer");
  failing.reach({ name: lost, nodeId: "peer" }, "stop", lost, "peer", true,
    "peer-unreachable");
  const open = await assess(pi, failing.ctx(), SPLIT);
  assert(open.isError, "any other failure is still a refusal");
  assertMatches(open.content[0].text, /peer-unreachable/);
});

test("a peer stop closes the launch on its own node", async () => {
  const { pi } = owner();
  const session = new Session();
  const [one] = agentIds(await assessed(pi, session, SPLIT));
  session.spawn({ status: "spawned", agent: { agentId: one, nodeId: "peer" },
    session: { name: one } }, ["--at=peer", "spawn"]);
  session.report(one, "report", "m-1", "peer");
  assertEq(boundary(pi, session)?.entries?.length, 1, "the peer report is noticed");

  session.reach({ name: one, nodeId: "peer", alive: true }, "stop", one, "peer");
  let open = await assess(pi, session.ctx(), SPLIT);
  assert(open.isError, "a run still alive does not settle the unit");
  assertMatches(open.content[0].text, /Repeat the same call/);

  session.reach({ name: one, nodeId: "elsewhere", alive: false }, "stop", one,
    "peer");
  open = await assess(pi, session.ctx(), SPLIT);
  assert(open.isError, "another node's answer does not settle it");

  session.reach({ name: one, nodeId: "peer", alive: false }, "stop", one, "peer");
  const closed = await assess(pi, session.ctx(), SPLIT);
  assert(!closed.isError, "a peer stop confirms the run ended");
});

test("an already ended run closes on the first stop and reuse resumes", async () => {
  const { pi } = owner();
  const session = new Session();
  const answer = await assessed(pi, session, SPLIT);
  const [one, two] = agentIds(answer);
  session.spawn({ status: "spawned", agent: { agentId: one, nodeId: "local" },
    session: { name: one } });
  session.spawn({ status: "spawned", agent: { agentId: two, nodeId: "local" },
    session: { name: two } });
  session.report(one);
  session.stop(one);
  const reuse = await assess(pi, session.ctx(), SPLIT);
  assert(!reuse.isError, "a confirmed close settles the unit again");
  assertMatches(reuse.content[0].text, /reuse/);
  assert(pi.gate({ toolName: "comms_spawn", input: { agentId: one } },
    session.ctx())?.block, "the launched id is never spawned twice");
});

test("progress mail and a peer report never settle a local launch", async () => {
  const { pi } = owner();
  const session = new Session();
  const answer = await assessed(pi, session, SPLIT);
  const [one, two] = agentIds(answer);
  session.spawn({ status: "spawned",
    agent: { agentId: one, nodeId: "peer" }, session: { name: one } },
  ["--at=peer", "spawn"]);
  session.spawn({ status: "spawned",
    agent: { agentId: two, nodeId: "local" }, session: { name: two } });
  session.report(one, "progress");
  assertEq(boundary(pi, session), undefined, "progress is not a report");
  session.report(one, "report", "m-2", "other-node");
  assertEq(boundary(pi, session), undefined, "a report from another node is ignored");
  session.report(one, "report", "m-3", "peer");
  const notice = boundary(pi, session);
  assertEq(notice?.entries?.length, 1, "the peer report is noticed");
  assertMatches(notice.entries[0].content, /comms_reach \{"action":"stop"/);
  assert(pi.gate({ toolName: "session_stop", input: { name: one } },
    session.ctx()) === undefined, "the stop tool itself stays reachable");
  session.stop(one);
  const again = await assess(pi, session.ctx(), SPLIT);
  assert(again.isError, "a same-named local stop never closes the peer launch");
  session.reach({ name: one, nodeId: "local", alive: false }, "stop", one);
  const here = await assess(pi, session.ctx(), SPLIT);
  assert(here.isError, "a stop aimed here never closes the peer launch");
  session.report(one, "report", "m-4", "peer", "stranger");
  assertEq(boundary(pi, session), undefined, "mail to another parent is ignored");
  session.report(two);
  assertEq(boundary(pi, session)?.entries?.length, 1,
    "the local report earns its own notice");
  assert(pi.gate({ toolName: "comms_reach", input: { name: two } },
    session.ctx())?.block, "a reach without an action still counts as open");
  assertEq(pi.gate({ toolName: "comms_send",
    input: { to: two, node: "elsewhere" } }, session.ctx()), undefined,
  "another node's same id is not this launch");
  assert(pi.gate({ toolName: "comms_send",
    input: { to: two, node: "local" } }, session.ctx())?.block,
  "the route's printed node still finds the local launch");
  assert(pi.gate({ toolName: "comms_reach",
    input: { name: two, node: "local" } }, session.ctx())?.block,
  "the route's printed node still finds the local launch");
});

test("a v5 receipt no longer admits work and its ids survive the next assessment", async () => {
  const { pi } = owner();
  const session = new Session();
  session.receipt({ ...SPLIT, version: 5,
    units: [{ id: "one", work: "first unit", agentId: "old-one" },
      { id: "two", work: "second unit", agentId: "old-two" }] });
  assert(pi.gate({ toolName: "edit", input: {} }, session.ctx())?.block,
    "an older contract does not admit gated work");
  const answer = await assessed(pi, session, SPLIT);
  assertEq(answer.details.receipt.version, DelegationContract.VERSION);
  assertEq(agentIds(answer)[0], "old-one", "the v5 id survives the new receipt");
  const [one] = agentIds(answer);
  session.spawn({ status: "spawned", agent: { agentId: one, nodeId: "local" },
    session: { name: one } });
  session.report(one);
  assertEq(boundary(pi, session)?.entries?.length, 1,
    "the new receipt recognizes the launch and its report");
});

test("a report that arrives before the spawn result still settles the launch", async () => {
  const { pi } = owner();
  const session = new Session();
  const answer = await assessed(pi, session, SPLIT);
  const [one] = agentIds(answer);
  session.callTool("spawn-1", "comms_spawn", { agentId: one });
  session.report(one);
  session.spawn({ status: "spawned", agent: { agentId: one, nodeId: "local" },
    session: { name: one } }, ["spawn"], "spawn-1");
  assertEq(boundary(pi, session)?.entries?.length, 1,
    "the report is matched once the launch is known");
  const late = new Session();
  const other = await assessed(pi, late, SPLIT);
  const [id] = agentIds(other);
  late.report(id);
  late.callTool("spawn-2", "comms_spawn", { agentId: id });
  late.spawn({ status: "spawned", agent: { agentId: id, nodeId: "local" },
    session: { name: id } }, ["spawn"], "spawn-2");
  assertEq(boundary(pi, late), undefined,
    "a report before the spawn call is not launch evidence");
});

test("a sibling call with the same id never attributes a stop", async () => {
  const { pi } = owner();
  const session = new Session();
  const answer = await assessed(pi, session, SPLIT);
  const [one, two] = agentIds(answer);
  session.spawn({ status: "spawned", agent: { agentId: one, nodeId: "local" },
    session: { name: one } });
  session.spawn({ status: "spawned", agent: { agentId: two, nodeId: "local" },
    session: { name: two } });
  const root = session.branch.at(-1).id;
  session.report(one);
  session.callTool("same", "session_stop", { name: one });
  session.append({ type: "message", message: { role: "assistant",
    content: [{ type: "toolCall", id: "same", name: "session_stop",
      arguments: { name: two } }] } }, false, root);
  session.append({ type: "message", message: { role: "toolResult",
    toolName: "session_stop", toolCallId: "same", isError: false,
    details: { ok: true, name: one, ended: true } } });
  const reuse = await assess(pi, session.ctx(), SPLIT);
  assert(!reuse.isError, "the stop on the same branch closes the launch");
  assertEq(boundary(pi, session), undefined,
    "no close notice survives the confirmed stop");
});

test("a report after a branch move still earns its close notice", async () => {
  const { pi } = owner();
  const session = new Session();
  const answer = await assessed(pi, session, SPLIT);
  const [one] = agentIds(answer);
  const cut = session.branch.length;
  session.callTool("spawn-branch", "comms_spawn", { agentId: one });
  session.spawn({ status: "spawned", agent: { agentId: one, nodeId: "local" },
    session: { name: one } }, ["spawn"], "spawn-branch");
  session.branch.length = cut;
  session.report(one);
  assertEq(boundary(pi, session)?.entries?.length, 1,
    "a report from the retargeted branch is still the launch's");
});

test("a stop result finds its call among several blocks", async () => {
  const { pi } = owner();
  const session = new Session();
  const answer = await assessed(pi, session, SPLIT);
  const [one] = agentIds(answer);
  session.spawn({ status: "spawned", agent: { agentId: one, nodeId: "local" },
    session: { name: one } });
  session.report(one);
  session.append({ type: "message", message: { role: "assistant",
    content: [
      { type: "toolCall", id: "other", name: "comms_send", arguments: {} },
      { type: "toolCall", id: "stop-9", name: "session_stop",
        arguments: { name: one } },
    ] } });
  session.append({ type: "message", message: { role: "toolResult",
    toolName: "session_stop", toolCallId: "stop-9", isError: false,
    details: { ok: true, name: one, ended: true } } });
  const reuse = await assess(pi, session.ctx(), SPLIT);
  assert(!reuse.isError, "the second block still attributes the result");
  assertEq(boundary(pi, session), undefined, "no notice survives the close");
});
