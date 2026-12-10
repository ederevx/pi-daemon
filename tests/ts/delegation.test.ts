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

  /** The one gate decision this extension registered. */
  gate(event: { toolName: string; input?: Record<string, unknown> }, ctx: unknown) {
    const handlers = this.handlers.get("tool_call") ?? [];
    assertEq(handlers.length, 1, "one tool_call handler");
    let decision: any;
    for (const handler of handlers) {
      const answer = handler(event, ctx) as any;
      if (answer) decision ??= answer;
    }
    return decision as { block?: boolean; reason?: string } | undefined;
  }
}

/** A branch, and the context usage a test controls. */
class Session {
  readonly branch: any[] = [];
  usage: { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
  throwing = false;

  ctx(): unknown {
    return {
      sessionManager: {
        getSessionId: () => "session-a",
        getBranch: () => this.branch,
        getEntries: () => this.branch,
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

  /** One tool result on the branch. */
  result(toolName: string, details: unknown, isError = false): void {
    this.branch.push({
      type: "message",
      message: { role: "toolResult", toolName, isError, details },
    });
  }

  /** A receipt as the assessment tool records it. */
  receipt(receipt: Record<string, unknown>): void {
    this.result(DelegationContract.TOOL, { receipt });
  }

  compaction(): void {
    this.branch.push({ type: "compaction" });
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

test("the assessment tool declares its escape and one gate handler", () => {
  const { pi } = owner();
  const tool = pi.tools.get(DelegationContract.TOOL);
  assert(tool, "the tool is registered");
  assertEq(tool.annotations?.readOnlyHint, true, "read-only hint");
  const escape = tool.annotations?.piGateEscape;
  assertEq(escape?.version, 1, "escape version");
  assertEq(escape?.admits?.join(","), DelegationContract.TOOL, "admits its own tool");
  assertEq(pi.handlers.get("tool_call")?.length, 1, "one gate handler");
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
