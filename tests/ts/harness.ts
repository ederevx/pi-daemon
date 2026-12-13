/**
 * pi-daemon — minimal zero-dependency TS test harness (same shape as the
 * pi-cache suite). Run from the repo root:
 *
 *   node --experimental-strip-types --experimental-transform-types tests/ts/run.ts
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export type TestFn = () => void | Promise<void>;

interface TestCase {
  name: string;
  fn: TestFn;
}

/** One case this host could not exercise, and why. */
interface SkippedCase {
  name: string;
  reason: string;
  kind: "unsupported" | "blocked";
  executed: boolean;
}

/** What this file measured, in the shape the pool's worker writes down. */
interface Report {
  ran: number;
  passed: number;
  failed: string[];
  skipped: SkippedCase[];
}

/** Thrown by `skip`, so a host without the property still reports it. */
class Skipped extends Error {}

class TestRegistry {
  private readonly cases: TestCase[] = [];
  private passed = 0;
  private readonly failures: string[] = [];
  private readonly skipped: SkippedCase[] = [];

  register(name: string, fn: TestFn): void {
    this.cases.push({ name, fn });
  }

  async runAll(): Promise<Report> {
    for (const testCase of this.cases) {
      try {
        await testCase.fn();
        this.passed++;
        console.log(`  ok   ${testCase.name}`);
      } catch (error) {
        if (error instanceof Skipped) {
          this.skipped.push({
            name: testCase.name,
            reason: error.message,
            kind: error.message.startsWith("blocked") ? "blocked" : "unsupported",
            executed: true,
          });
          console.log(`  skip ${testCase.name} (${error.message})`);
          continue;
        }
        this.failures.push(testCase.name);
        console.error(`  FAIL ${testCase.name}`);
        console.error(
          `       ${error instanceof Error ? error.stack ?? error.message : String(error)}`,
        );
      }
    }
    console.log(
      `\n${this.passed}/${this.cases.length} passed` +
        (this.skipped.length > 0 ? `, ${this.skipped.length} skipped` : ""),
    );
    if (this.failures.length > 0) {
      console.error(`Failed: ${this.failures.join(", ")}`);
    }
    if (this.skipped.length > 0) {
      console.error(
        "Unsupported on this host: " +
          this.skipped.map((entry) => `${entry.name}: ${entry.reason}`).join("; "),
      );
    }
    const report: Report = {
      ran: this.cases.length,
      passed: this.passed,
      failed: [...this.failures],
      skipped: [...this.skipped],
    };
    // One machine-readable line for a reader that parses text: the gate
    // reads "name: reason", so the skips keep that shape here even though
    // the report above carries them apart.
    console.log(
      "pi-ts-summary " +
        JSON.stringify({
          ...report,
          skipped: report.skipped.map((entry) => `${entry.name}: ${entry.reason}`),
        }),
    );
    return report;
  }

  get failed(): number {
    return this.failures.length;
  }

  get unsupported(): number {
    return this.skipped.length;
  }
}

export const registry = new TestRegistry();

export function test(name: string, fn: TestFn): void {
  registry.register(name, fn);
}

/** Report this test as not applicable on this host, with the reason. */
export function skip(reason: string): never {
  throw new Skipped(reason);
}

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function assertEq<T>(actual: T, expected: T, message?: string): void {
  if (actual !== expected) {
    throw new Error(
      `${message ?? "assertEq"} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

export function assertMatches(actual: string, pattern: RegExp, message?: string): void {
  if (!pattern.test(actual)) {
    throw new Error(`${message ?? "assertMatches"} — ${JSON.stringify(actual)} !~ ${pattern}`);
  }
}

export async function waitFor(
  predicate: () => boolean,
  message: string,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`waitFor timeout: ${message}`);
}

let scratchRoot: string | undefined;

/** The host's scratch directory: a harness-provided TMPDIR first, else this
 *  suite's directory under ~/.tmp (never /tmp, never ~/tmp). */
function hostScratch(): string {
  const scratch =
    process.env.TMPDIR || join(homedir(), ".tmp", "pdt");
  mkdirSync(scratch, { recursive: true });
  return scratch;
}

/** One scratch root per run, under the host's scratch directory. */
export function scratchDir(): string {
  if (scratchRoot === undefined) {
    scratchRoot = mkdtempSync(join(hostScratch(), "pi-daemon-ts-tests-"));
  }
  return scratchRoot;
}

export function cleanupScratch(): void {
  if (scratchRoot !== undefined) {
    rmSync(scratchRoot, { recursive: true, force: true });
    scratchRoot = undefined;
  }
}

/** The host packages package.json declares as peers that do not resolve
 *  from this checkout: a module importing one cannot load. */
export function preflight(): string | undefined {
  const missing = unresolvedPeers();
  if (missing.length === 0) return undefined;
  return `blocked: ${missing.join(", ")} unresolved; link package.json's ` +
    "peerDependencies from the pi install into node_modules/";
}

export function unresolvedPeers(): string[] {
  const manifest = JSON.parse(
    readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
  );
  return Object.keys(manifest.peerDependencies ?? {}).filter((name) => {
    try {
      import.meta.resolve(name);
      return false;
    } catch {
      return true;
    }
  });
}

/** The roots, service identities and session identities the suite owns.
 *  An inherited value names the live host instead. */
const OWNED_ROOTS: Record<string, string[]> = {
  home: ["HOME", "USERPROFILE"],
  appdata: ["APPDATA"],
  localappdata: ["LOCALAPPDATA"],
  temp: ["TEMP", "TMP", "TMPDIR"],
  runtime: ["XDG_RUNTIME_DIR"],
  state: ["XDG_STATE_HOME"],
  config: ["XDG_CONFIG_HOME"],
  data: ["XDG_DATA_HOME"],
  agent: ["PI_CODING_AGENT_DIR"],
  "daemon-state": ["PI_DAEMON_STATE_DIR"],
  "daemon-runtime": ["PI_DAEMON_RUNTIME_DIR"],
  services: ["PI_SERVICES_DIR"],
};

const CLEARED_VARIABLES = [
  "PI_DAEMON_ENDPOINT",
  "PI_HOSTED",
  "PI_HOSTED_SESSION",
  "PI_DAEMON_RUN_ID",
  "PI_DAEMON_RUN_GENERATION",
  "PI_COMMS_AGENT_ID",
  "PI_COMMS_SPAWN_ID",
  "PI_DELEGATION_GATE",
  "PI_DELEGATION_BAND_PERCENT",
  "PI_DELEGATION_LARGE_PERCENT",
];

/** Point this process at a scratch tree before any product module resolves
 *  a host root, so no test dials, writes or signals the live daemon. */
export function isolateHost(): void {
  const root = scratchDir();
  for (const [directory, names] of Object.entries(OWNED_ROOTS)) {
    const target = join(root, directory);
    mkdirSync(target, { recursive: true });
    for (const name of names) process.env[name] = target;
  }
  for (const name of CLEARED_VARIABLES) delete process.env[name];
}

/** Save/restore env around a test body (async-aware). */
/** Forces `process.platform` for the body — the extension's launch
 *  shape (interpreter prefix, probe paths) follows the host platform,
 *  so POSIX-path tests must pin it explicitly to be portable to a
 *  Windows test host. Restores the real platform afterwards. */
export async function withPlatform(
  platform: string,
  fn: () => void | Promise<void>,
): Promise<void> {
  const real = process.platform;
  Object.defineProperty(process, "platform", {
    value: platform, configurable: true,
  });
  try {
    await fn();
  } finally {
    Object.defineProperty(process, "platform", {
      value: real, configurable: true,
    });
  }
}

export async function withEnv(
  overrides: Record<string, string | undefined>,
  fn: () => void | Promise<void>,
): Promise<void> {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(overrides)) saved.set(key, process.env[key]);
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}