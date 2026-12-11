/** pi-daemon — the ticket feed, live view and group wait, pinned exactly. */

import { initTheme, keyHint } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

import { test, assert, assertEq } from "./harness.ts";
import { TicketGroupWait, WaitCancelled } from "../../pi/extensions/tickets/group-wait.ts";
import { outcomeColor, TicketStreamView } from "../../pi/extensions/tickets/stream-view.ts";
import { TicketFeed } from "../../pi/extensions/tickets/ticket-feed.ts";
import { TicketStream } from "../../pi/extensions/tickets/ticket-stream.ts";

function ticket(id: string, status = "running", exit: number | null = null,
  error: string | null = null) {
  // A start in the far future clamps the runtime to zero.
  return { id, command: `cmd ${id}`, status, exit, error, started: 9e12 } as never;
}

async function streamOf(id: string, text: string): Promise<TicketStream> {
  const all = Buffer.from(text, "utf8");
  const stream = new TicketStream(id);
  await stream.pull({
    outputFrom: async (_id, offset) =>
      ({ data: all.subarray(offset), next: all.length }),
  }, 2);
  return stream;
}

const theme = {
  fg: (role: string, text: string) => `${role}[${text}]`,
  bold: (text: string) => `*${text}*`,
} as never;

function rendered(result: unknown, isPartial: boolean, expanded = false): string {
  const slot = new Text("", 0, 0);
  let captured = "";
  slot.setText = (text: string) => { captured = text; };
  const component = new TicketStreamView().render(
    result as never, { isPartial, expanded } as never, theme,
    { lastComponent: slot });
  assert(component === slot, "the last component is reused");
  return captured;
}

function partial(streams: unknown[], expanded = false): string {
  return rendered({ content: [], details: { streams } }, true, expanded);
}

function detail(id: string, over: Record<string, unknown> = {}) {
  return { id, command: "", state: "running", exit: null, runtimeSeconds: 0,
    waitSeconds: 0, tail: "", behind: false, ...over };
}

test("tickets: the feed's headers and stream details", async () => {
  const feed = new TicketFeed(["t-1", "t-2", "t-3"], () => {});
  feed.update([ticket("t-1"), ticket("t-2", "failed", 2, "boom")],
    new Map([["t-1", await streamOf("t-1", "out\n")]]), 3.6);
  const frame = feed.frame();
  assertEq(frame.text,
    "waiting for ticket t-1 (4s elapsed)\nout\nticket t-2 failed exit 2 (boom)");
  assertEq(JSON.stringify(frame.streams), JSON.stringify([
    detail("t-1", { command: "cmd t-1", waitSeconds: 3.6, tail: "out\n" }),
    detail("t-2", { command: "cmd t-2", state: "failed", exit: 2, waitSeconds: 3.6 }),
    detail("t-3", { runtimeSeconds: 3.6, waitSeconds: 3.6 }),
  ]));
});

test("tickets: the feed folds past eight streams", () => {
  const ids = Array.from({ length: 10 }, (_, i) => `t-${i + 1}`);
  const feed = new TicketFeed(ids, () => {});
  feed.update(ids.slice(0, 9).map((id) => ticket(id, "done", 0)), new Map(), 0);
  assertEq(feed.frame().text, [
    ...ids.slice(0, 8).map((id) => `ticket ${id} done exit 0`),
    "+2 more: t-9(done), t-10(running)",
  ].join("\n"));
});

test("tickets: the feed clips a line to its newest 400 bytes", async () => {
  const feed = new TicketFeed(["t-1"], () => {});
  feed.update([ticket("t-1")], new Map([["t-1", await streamOf("t-1",
    `${"x".repeat(500)}\n${"y".repeat(400)}`)]]), 0);
  assertEq(feed.frame().text, "waiting for ticket t-1 (0s elapsed)\n" +
    `\u2026${"x".repeat(400)}\n${"y".repeat(400)}`);
});

test("tickets: the feed drops the longest section's oldest lines", async () => {
  const lines = Array.from({ length: 200 }, (_, i) =>
    `L${String(i).padStart(4, "0")}`.padEnd(99, "x"));
  const tail = `${lines.join("\n")}\n`;
  const feed = new TicketFeed(["t-1", "t-2"], () => {});
  feed.update([ticket("t-1"), ticket("t-2")], new Map([
    ["t-1", await streamOf("t-1", tail)], ["t-2", await streamOf("t-2", tail)],
  ]), 0);
  // 40072 bytes need 237 drops; a tie takes the first section's line.
  assertEq(feed.frame().text, [
    "waiting for ticket t-1 (0s elapsed)", ...lines.slice(119),
    "waiting for ticket t-2 (0s elapsed)", ...lines.slice(118),
  ].join("\n"));
});

test("tickets: the feed delivers changes only, until closed", () => {
  const texts: string[] = [];
  const feed = new TicketFeed(["t-1"], (frame) => {
    texts.push(frame.text);
    throw new Error("renderer");
  });
  feed.deliverIfChanged();
  feed.update([ticket("t-1")], new Map(), 1);
  feed.deliverIfChanged();
  feed.deliverIfChanged();
  feed.update([ticket("t-1")], new Map(), 2);
  feed.deliverIfChanged();
  feed.close();
  feed.update([ticket("t-1")], new Map(), 3);
  feed.deliverIfChanged();
  assertEq(texts.join("|"), "waiting for ticket t-1 (1s elapsed)|" +
    "waiting for ticket t-1 (2s elapsed)");
});

test("tickets: a live band, its clean tail and the expand hint", () => {
  initTheme("dark");
  const hint = ` muted[(]${keyHint("app.tools.expand", "to expand")}muted[)]`;
  const stream = detail("t-1", { command: "c".repeat(70), runtimeSeconds: 12.4,
    waitSeconds: 4, tail: "a\rb\n\u001b[31mred\u001b[0m\n", behind: true });
  const band = "dim[▌] accent[*t-1*] " +
    `dim[running 12s (waited 4s) ... catching up] dim[${"c".repeat(60)}]`;
  assertEq(partial([stream]), `${band}${hint}\ntoolOutput[b]\ntoolOutput[red]`);
  assertEq(partial([stream], true), `${band}\ntoolOutput[b]\ntoolOutput[red]`);
  assertEq(partial([detail("t-2", { state: "done", exit: 0, tail: "x\nabc\r" })]),
    "success[▌] accent[*t-2*] success[done exit 0] dim[]\ntoolOutput[x]",
    "a line emptied by its carriage return is the trailing blank");
});

test("tickets: the live view folds past eight streams", () => {
  initTheme("dark");
  const hint = ` muted[(]${keyHint("app.tools.expand", "to expand")}muted[)]`;
  const streams = Array.from({ length: 9 }, (_, i) =>
    detail(`t-${i + 1}`, { state: "lost" }));
  const out = streams.slice(0, 8).flatMap((s, i) => [
    `warning[▌] accent[*${s.id}*] warning[lost] dim[]${i === 0 ? hint : ""}`,
    "toolOutput[]",
  ]);
  assertEq(partial(streams), [...out, "muted[+1 more: t-9(lost)]"].join("\n"));
});

test("tickets: a final result previews ten lines", () => {
  initTheme("dark");
  const lines = Array.from({ length: 12 }, (_, i) => `l${i}`);
  const shown = lines.map((line) => `toolOutput[${line}]`);
  const result = { content: [{ type: "text", text: lines.join("\n") }] };
  assertEq(rendered(result, false), shown.slice(0, 10).join("\n") +
    `muted[\n... (2 more lines,] ${keyHint("app.tools.expand", "to expand")}muted[)]`);
  assertEq(rendered(result, false, true), shown.join("\n"));
});

test("tickets: the outcome color of each state", () => {
  const colors = [["running", null], ["done", 0], ["done", 3], ["failed", null],
    ["cancelled", null], ["cancelled", 1], ["lost", null]] as const;
  assertEq(colors.map(([state, exit]) => outcomeColor(state, exit)).join(),
    "dim,success,error,error,warning,error,warning");
});

test("tickets: a wait for all observes each completion every round", async () => {
  const rounds = [["done", "running"], ["done", "done"]];
  let round = 0;
  const seen: string[] = [];
  const updates: string[] = [];
  const client = {
    list: async () => rounds[round++].map((s, i) => ticket(`t-${i + 1}`, s)),
    wait: async () => { throw new Error("no probe"); },
    outputFrom: async () => { throw new Error("pull failed"); },
  };
  const outcome = await new TicketGroupWait(client as never, 1).run({
    ids: ["t-1", "t-2"], mode: "all", bound: Infinity,
    feed: new TicketFeed(["t-1", "t-2"], (frame) => updates.push(frame.text)),
    onObserved: (t) => seen.push(t.id),
  });
  assertEq(seen.join(), "t-1,t-1,t-2");
  assertEq(outcome.completed.join(), "t-1,t-2");
  assertEq(updates.join("|"),
    "ticket t-1 done\nwaiting for ticket t-2 (0s elapsed)",
    "a failed pull still publishes");
});

test("tickets: a stop mid-round falls back to the last records", async () => {
  let stop = false;
  let lists = 0;
  const client = {
    list: async () => {
      if (++lists === 1) return [ticket("t-1")];
      stop = true;
      return [];
    },
    wait: async () => { throw new Error("no probe past a stop"); },
  };
  const outcome = await new TicketGroupWait(client as never, 1).run({
    ids: ["t-1"], mode: "first", bound: Infinity, shouldYield: () => stop,
  });
  assertEq(lists, 2);
  assertEq(outcome.running.join(), "t-1");
});

test("tickets: a missing id's probe error and a stopped wait reject", async () => {
  const client = {
    list: async () => [],
    wait: async () => { throw new Error("unknown ticket"); },
  };
  const run = async (bound: number): Promise<unknown> => {
    try {
      return await new TicketGroupWait(client as never, 1)
        .run({ ids: ["t-1"], mode: "first", bound });
    } catch (error) {
      return error;
    }
  };
  assertEq(String(await run(Infinity)), "Error: unknown ticket");
  const stopped = await run(0);
  assert(stopped instanceof WaitCancelled, "a spent bound cancels");
  assertEq((stopped as Error).message, "the wait ended before the daemon replied");
});

test("tickets: an abort wakes the poll sleep at once", async () => {
  const controller = new AbortController();
  const started = performance.now();
  const outcome = await new TicketGroupWait({
    list: async () => {
      setTimeout(() => controller.abort(), 10);
      return [ticket("t-1")];
    },
  } as never, 30000).run({
    ids: ["t-1"], mode: "first", bound: Infinity, signal: controller.signal,
  });
  assertEq(outcome.running.join(), "t-1");
  assert(performance.now() - started < 5000, "the sleep did not run out");
});
