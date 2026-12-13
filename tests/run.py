#!/usr/bin/env python3
"""pi-daemon validation runner: OOP/removal lint, unit tests, and the
real daemon+client integration test. Zero dependencies (stdlib only).

Every step's jobs run in one pool, each in a process and a scratch tree of
its own, so no test can read, write or signal the host's own daemon roots.
The pool never starts more jobs than this host has processors, and a
step's outcomes are read back in job order. The gate also snapshots the
host's installed descriptors before and after the run, read-only, and
compares them in full.

The runner reports what it measured, not what it hoped: the exact
invocation, each step's outcome, how many tests ran, and every case this
host could not exercise - as unsupported when the platform does not
implement the property, as blocked when a prerequisite is unavailable.
A suite that skips its way to exit zero is never called a pass.

Exit codes: 0 every step passed and nothing was blocked; 1 a step failed
or the host's daemon did not survive; 2 validation was incomplete
because a case reported its prerequisite blocked.

Usage:
    python3 tests/run.py [--typescript-only]
"""

import argparse
import hashlib
import json
import os
import re
import shlex
import socket
import sys
import tempfile
import threading

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(REPO, "pi", "lib"))

from kit import verify  # noqa: E402

# What this gate runs must be the kit its owner published, decided before
# any module of it - or of the suite that uses it - is imported.
verify.verify(os.path.join(REPO, "tests", "kit"))

from kit import configuration  # noqa: E402
from kit import pool as scheduler  # noqa: E402
from kit import process as supervisor  # noqa: E402
from kit import result  # noqa: E402
from kit import typescript  # noqa: E402

import isolation  # noqa: E402
import pi_platform
import pi_services

# A skip that names an unavailable prerequisite is blocked, not
# unsupported: the property may well hold here, the host just cannot show
# it. `skipTest("blocked: long paths are disabled")` is the form.
BLOCKED = "blocked"

RAN = re.compile(r"^Ran (?P<count>\d+) tests? in ")
SKIPPED = re.compile(
    r"^(?P<name>\S+) \((?P<where>[^)]*)\) \.\.\. skipped (?P<reason>.*)$")
PROBLEM = re.compile(
    r"^(?P<kind>FAIL|ERROR): (?P<name>\S+) \((?P<where>[^)]*)\)")


def _keep_logs(name, index, output):
    """Copy one failed step's output where the next reader can open it."""
    slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-") or "step"
    # A directory per failure: a rerun, or two gates at once, must not
    # overwrite the evidence the other one kept.
    directory = tempfile.mkdtemp(prefix="pi-daemon-gate-logs-",
                                 dir=isolation.host_scratch())
    path = os.path.join(directory, "step-%d-%s.log" % (index, slug))
    with open(path, "w", encoding="utf-8", errors="replace") as handle:
        handle.write(output)
    return path


class Step:
    """One named command, or one plan of jobs, and what their output says.

    The output is read because a `unittest` module exits zero while skipping
    tests, and a gate that trusts the exit code alone reports coverage it
    never had; a structured job writes its counts down instead, and those
    are read as the document they are. Every job runs in the one pool and
    the outcomes come back in job order, so the report is the same whatever
    order the workers finished in.
    """

    def __init__(self, name, command=(), suite=False):
        self.name = name
        self.command = tuple(command)
        self.suite = suite
        self.returncode = 0
        self.ran = 0
        self.failed = []
        self.unsupported = []
        self.blocked = []
        self.kept = None

    def jobs(self, settings):
        """The jobs this step runs, numbered from zero."""
        return (result.Job(index=0, name=self.name, command=self.command,
                           cwd=REPO, timeout_seconds=settings.timeout),)

    def outcomes(self, pool, settings):
        """Every job's outcome, in job order."""
        return pool.run(self.jobs(settings))

    def execute(self, pool, settings, index):
        print(f"== {self.name} ==")
        outcomes = ()
        try:
            outcomes = tuple(self.outcomes(pool, settings))
            output = "".join(self._replay(outcome) for outcome in outcomes)
            self.accept(outcomes)
            if self.suite and self.ran == 0 and not self.failed:
                # A suite that reports no count is a step whose coverage
                # nobody measured, whatever its exit code said.
                self.failed.append("no test count reported")
            print()
            ok = self.returncode == 0 and not self.failed
            print(f"{self.name}: ok" if ok
                  else f"{self.name}: FAILED ({self.returncode})")
            if not ok:
                # The job trees go away with the run, so a failure's own
                # output is copied out: a report that names a failure and
                # cannot show it leaves the next reader to guess.
                self.kept = _keep_logs(self.name, index, output)
                print("output kept: " + self.kept)
        finally:
            for outcome in outcomes:
                self._release(pool, outcome)
        return self.returncode == 0 and not self.failed

    def accept(self, outcomes):
        """Read every outcome, in job order, into this step's counts."""
        for outcome in outcomes:
            if outcome.job.kind == result.PREFLIGHT:
                self._answer(outcome)
            elif outcome.job.kind in result.STRUCTURED:
                self._measure(outcome)
            else:
                self._read(self._log(outcome))
        self.returncode = next(
            (outcome.returncode if outcome.returncode is not None else 1
             for outcome in outcomes if outcome.failed), 0)

    def _replay(self, outcome):
        """One job's command and output, printed where it happened."""
        print("command: " + shlex.join(outcome.job.command))
        text = self._log(outcome)
        sys.stdout.write(text)
        return text

    def _log(self, outcome):
        """A job's own output, and what the pool had to say about it."""
        text = ""
        if outcome.log_path:
            try:
                with open(outcome.log_path, "r", encoding="utf-8",
                          errors="replace") as handle:
                    text = handle.read()
            except OSError:
                text = ""
        if outcome.error:
            text += "%s: %s\n" % (outcome.job.name, outcome.error)
        return text if not text or text.endswith("\n") else text + "\n"

    def _release(self, pool, outcome):
        """Give a job's tree back; a tree an unconfirmed process owns stays."""
        try:
            pool.process.cleanup(outcome)
        except ValueError as error:
            self.failed.append(str(error))

    def _measure(self, outcome):
        """One job's own document: the counts it measured, not its exit code."""
        try:
            measured = result.read_result(outcome)
        except ValueError as error:
            self.failed.append(outcome.job.name)
            print("  unreadable: %s" % (error,))
            return
        self.ran += measured.ran
        self.failed.extend(measured.failed)
        for entry in measured.skipped:
            self._classify(entry.name, entry.kind, entry.reason)

    def _answer(self, outcome):
        """One suite-level answer: a case named for the suite, or nothing."""
        try:
            reason = typescript.read_preflight(outcome)
        except ValueError as error:
            self.failed.append(outcome.job.name)
            print("  unreadable: %s" % (error,))
            return
        if not reason:
            return
        self.ran += 1
        kind = (result.BLOCKED if reason.startswith(BLOCKED)
                else result.UNSUPPORTED)
        self._classify(SUITE_CASE, kind, reason)

    def _read(self, output):
        for line in output.splitlines():
            found = RAN.match(line)
            if found:
                self.ran = int(found.group("count"))
                continue
            found = SKIPPED.match(line)
            if found:
                # The case is named by its id and its module; the reason is
                # what says whether the host could not show the property.
                self._skip("%s (%s)" % (found.group("name"),
                                        found.group("where")),
                           found.group("reason"))
                continue
            found = PROBLEM.match(line)
            if found:
                self.failed.append("%s (%s)" % (found.group("name"),
                                                found.group("where")))

    def _skip(self, entry, detail):
        """Sort one skipped case the printed text reported."""
        if detail:
            name, rest = entry, detail
        elif ": " in entry:
            name, rest = entry.split(": ", 1)
        else:
            name, rest = entry, ""
        reason = rest.strip().strip("'\"").strip()
        kind = (result.BLOCKED if reason.startswith(BLOCKED)
                else result.UNSUPPORTED)
        self._classify(name, kind, reason)

    def _classify(self, name, kind, reason):
        """Record one skipped case as the kind its producer declared."""
        text = reason.strip().strip("'\"").strip()
        if kind == result.BLOCKED and text.startswith(BLOCKED):
            text = text[len(BLOCKED):].lstrip(" :")
        if kind == result.BLOCKED:
            self.blocked.append((name, text))
        else:
            self.unsupported.append((name, text))

    @property
    def passed(self):
        if not self.suite:
            return 1 if self.returncode == 0 else 0
        return max(0, self.ran - len(self.failed)
                   - len(self.unsupported) - len(self.blocked))


# The extension's own Node suite: this gate is its manifest, so a file that
# is not listed here never runs.
TYPESCRIPT_FILES = (
    "daemon.test.ts",
    "completion.test.ts",
    "offload.test.ts",
    "offload-owners.test.ts",
    "offload-policy.test.ts",
    "pre-daemon.test.ts",
    "delegation.test.ts",
    "remote-guard.test.ts",
    "settings.test.ts",
    "settings-kit.test.ts",
    "settings-parity.test.ts",
    "provisioning.test.ts",
    "discovery.test.ts",
    "comms-tools.test.ts",
    "comms-session-tools.test.ts",
    "comms-delivery.test.ts",
    # The four gates composed: every handler order, both full walk orders.
    "gate-composition.test.ts",
    "settings-reconciler.test.ts",
    "control.test.ts",
    "shared-text.test.ts",
    "tickets.test.ts",
    "sessions.test.ts",
    # Isolated from the process-wide state each test needs: this file drives
    # its own publishers, and lifts every stop it sets.
    "session-state.test.ts",
)

# The case that answers for a suite no host here can run as a whole.
SUITE_CASE = "extension suite"


class TypeScriptStep(Step):
    """The extension's Node files, one job each, after one decision.

    Whether the suite can run here at all is a suite-level question: asked
    before any file is submitted, a host without the extension's peers
    reports one blocked case instead of one per file.
    """

    def __init__(self, name, root, harness, names):
        super().__init__(name, suite=True)
        self.root = root
        self.harness = harness
        self.names = tuple(names)

    def outcomes(self, pool, settings):
        suite, reason = self._suite(settings)
        if suite is None:
            # A prerequisite, not a verdict: no file can run without Node.
            self.ran += 1
            self._classify(SUITE_CASE, result.BLOCKED, reason)
            return ()
        asked = tuple(pool.run((suite.preflight_job(),)))
        if not self._may_run(asked[0]):
            return asked
        return asked + tuple(pool.run(suite.jobs(self.names)))

    def _suite(self, settings):
        """This suite's job factory, or why this host has none."""
        try:
            return typescript.TypeScriptSuite(
                self.root, self.harness, settings.timeout), None
        except typescript.NodeUnavailable as error:
            return None, str(error)

    def _may_run(self, outcome):
        """Whether this host may run the suite: any reason at all refuses.

        A document that does not parse is a refusal here and a failure in
        `accept`, so no file is ever submitted on a guess.
        """
        try:
            return not typescript.read_preflight(outcome)
        except ValueError:
            return False


class Sentinel:
    """A service outside every suite root that no test may reach.

    The environment names the suite's own services directory, so a test
    that dials a service dials a scratch fixture. This descriptor lives in
    a sibling directory nothing points at, behind a listener that counts
    its connections: whatever the count is at the end is evidence about
    the names the suite inherited from outside its own tree.
    """

    TOKEN = "sentinel-not-a-real-token"

    def __init__(self, root):
        self.root = root
        self.connections = []
        self._listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._listener.bind(("127.0.0.1", 0))
        self._listener.listen(8)
        self._listener.settimeout(0.5)
        host, port = self._listener.getsockname()
        endpoint = os.path.join(root, "sentinel-endpoint.json")
        pi_platform.AtomicStateFile(endpoint).write(
            {"host": host, "port": port, "token": self.TOKEN})
        pi_services.ServiceDirectory(root=root).publish(
            endpoint, ["sentinel-not-a-real-service"], pid=os.getpid())
        self._running = True
        self._thread = threading.Thread(target=self._accept, daemon=True)
        self._thread.start()

    def _accept(self):
        while self._running:
            try:
                connection, _ = self._listener.accept()
            except OSError:
                continue
            self.connections.append(connection.getpeername())
            connection.close()

    def close(self):
        self._running = False
        self._thread.join(2.0)
        self._listener.close()


def host_daemons(process):
    """The host's installed descriptors, in full, and the identity of each.

    Read-only: discovery lists and reads files, and the start token is a
    query on a live handle, never a signal. The digest of each endpoint
    file stands in for its content, so a comparison never prints a token.
    None means the host's own services root could not be read at all.
    """
    try:
        entries = pi_services.ServiceDirectory().find()
    except OSError:
        return None
    snapshot = []
    for entry in entries:
        pid = entry.get("pid")
        token = (process.process_start_token(pid)
                 if isinstance(pid, int) and not isinstance(pid, bool)
                 else None)
        snapshot.append({
            "descriptor": json.dumps(entry, sort_keys=True, default=str),
            "endpoint": _file_digest(entry.get("endpoint_file")),
            "pid": pid,
            "token": token,
        })
    return snapshot


def _file_digest(path):
    """One file's size, mtime and content hash, or None when absent."""
    if not isinstance(path, str):
        return None
    try:
        info = os.stat(path)
        with open(path, "rb") as handle:
            content = handle.read()
    except OSError:
        return None
    return {"size": info.st_size, "mtime": info.st_mtime_ns,
            "sha256": hashlib.sha256(content).hexdigest()}


def preservation(before, after):
    """Whether the host's daemon survived the run unchanged."""
    if before is None or after is None:
        return ("not verified", "the host's services root was unreadable")
    if not before:
        return ("not verified",
                "no installed daemon was running when the suite started, "
                "so continuity cannot be established")
    if before != after:
        return ("VIOLATED",
                "installed descriptors changed: %r -> %r"
                % (before, after))
    if any(entry["pid"] is None or entry["token"] is None for entry in before):
        return ("not verified",
                "a live descriptor carried no pid or process start token, "
                "so continuity cannot be proven")
    return ("verified",
            "%d installed descriptor(s) kept their pid, start token, "
            "fields and endpoint bytes" % len(before))


def typescript_step():
    """The extension's Node suite, as this gate declares it."""
    return TypeScriptStep("extension tests (TS)", REPO,
                          os.path.join(REPO, "tests", "ts", "harness.ts"),
                          TYPESCRIPT_FILES)


def steps():
    """The gate, in order: lint, unit suites, then the real integrations."""
    python = sys.executable
    return [
        Step("OOP + removal lint", [python, "tests/oop_lint.py"]),
        Step("settings parity tests",
             [python, "tests/settings_parity_test.py", "-v"], suite=True),
        Step("unified service tests", [python, "tests/service_test.py", "-v"],
             suite=True),
        Step("sessions domain tests", [python, "tests/session_test.py", "-v"],
             suite=True),
        Step("transcripts domain tests",
             [python, "tests/transcripts_test.py", "-v"], suite=True),
        Step("tasks domain tests", [python, "tests/tasks_test.py", "-v"],
             suite=True),
        Step("migration tests", [python, "tests/migration_test.py", "-v"],
             suite=True),
        Step("comms domain tests", [python, "tests/comms_test.py", "-v"],
             suite=True),
        Step("comms socket tests",
             [python, "tests/comms_rpc_test.py", "-v"], suite=True),
        Step("comms session wire tests",
             [python, "tests/comms_session_test.py", "-v"], suite=True),
        Step("service discovery tests",
             [python, "tests/comms_discovery_test.py", "-v"], suite=True),
        Step("pi-comms CLI tests", [python, "tests/pi_comms_test.py", "-v"],
             suite=True),
        Step("pi-rc discovery tests",
             [python, "tests/pi_rc_discovery_test.py", "-v"], suite=True),
        Step("pi-rc activation tests",
             [python, "tests/pi_rc_activation_test.py", "-v"], suite=True),
        Step("pi-rc relay tests",
             [python, "tests/pi_rc_relay_test.py", "-v"], suite=True),
        typescript_step(),
        # The kit this gate runs everything else with, and the report's own
        # reader: a gate cannot claim a property its own engine fails.
        Step("test kit tests", [python, "tests/kit_test.py"], suite=True),
        Step("suite isolation test", [python, "tests/isolation_test.py", "-v"],
             suite=True),
        Step("gate report tests", [python, "tests/gate_report_test.py", "-v"],
             suite=True),
        # Its own harness: it reports integration outcomes, not test counts.
        Step("daemon integration test",
             [python, "tests/daemon_integration_test.py"]),
        Step("install script tests", [python, "tests/install_test.py", "-v"],
             suite=True),
        Step("ConPTY backend (skips off Windows)",
             [python, "tests/conpty_test.py"], suite=True),
    ]


def report(ran_steps, invocation, before, after, sentinel):
    """Print the gate's own measurement, and say what it does not cover."""
    failed_steps = [step for step in ran_steps
                    if step.returncode != 0 or step.failed]
    unsupported = [(step, case) for step in ran_steps
                   for case in step.unsupported]
    blocked = [(step, case) for step in ran_steps for case in step.blocked]
    tests = sum(step.ran for step in ran_steps if step.suite)
    checks = [step for step in ran_steps if not step.suite]
    silent = [step for step in ran_steps
              if step.returncode != 0 and not step.failed]
    failures = sum(len(step.failed) for step in ran_steps) + len(silent)
    passed = sum(step.passed for step in ran_steps)
    print("== validation report ==")
    print("command: " + invocation)
    print("passed: %d" % passed)
    print("failed: %d%s" % (failures, " - " if failures else ""))
    for step in failed_steps:
        print("  - %s: exited %s" % (step.name, step.returncode))
    print("unsupported: %d%s" % (len(unsupported), " - " if unsupported else ""))
    for step, (identifier, reason) in unsupported:
        print("  - %s: %s - %s" % (step.name, identifier, reason))
    print("blocked: %d%s" % (len(blocked), " - " if blocked else ""))
    for step, (identifier, reason) in blocked:
        print("  - %s: %s - %s" % (step.name, identifier, reason))
    print("steps: %d passed, %d failed of %d"
          % (len(ran_steps) - len(failed_steps), len(failed_steps),
             len(ran_steps)))
    print("checks (steps whose output no test counts): %d of %d"
          % (sum(step.passed for step in checks), len(checks)))
    print("tests: %d ran, %d passed, %d failed"
          % (tests, sum(step.passed for step in ran_steps if step.suite),
             sum(len(step.failed) for step in ran_steps)))
    state, detail = preservation(before, after)
    print("host preservation: %s - %s" % (state, detail))
    if sentinel.connections:
        print("sentinel protection: VIOLATED - %d connection(s) reached the "
              "sentinel service in a directory no suite root names: %r"
              % (len(sentinel.connections), sentinel.connections))
    else:
        print("sentinel protection: verified - nothing connected to the "
              "sentinel service in a directory no suite root names")
    if unsupported:
        print()
        print("This host does not implement every property the suite "
              "asserts; the cases above are named, and the POSIX-only ones "
              "are expected on Windows: owner/group/other mode equality, "
              "POSIX terminal signal semantics and real systemd user units. "
              "The Windows-only ones are expected elsewhere: ConPTY "
              "hosting and the ConPTY backend.")
    return failed_steps, blocked


def main(arguments):
    """Run the steps this invocation asked for, and report what they measured."""
    parser = argparse.ArgumentParser(description="Validate pi-daemon.")
    parser.add_argument("--typescript-only", action="store_true",
                        help="run the extension's Node suite alone")
    requested = parser.parse_args(arguments)
    settings = configuration.Configuration.from_environment()
    scratch = isolation.ScratchEnvironment()
    # One pool for the whole gate: the host's own processor count is the
    # ceiling, and every job runs in a tree and an environment of its own.
    # Those trees sit in the host's short scratch directory rather than
    # inside this run's own: a case that binds a unix socket has only the
    # platform's path limit to live within, and one level less is that much
    # more room for the endpoint it must not move.
    runner = supervisor.Process(isolation.host_scratch(), settings,
                               isolation.policy())
    pool = scheduler.TestPool(process=runner, settings=settings)
    control = pi_platform.ProcessControl()
    invocation = shlex.join([sys.executable] + sys.argv)
    before = host_daemons(control)
    # Not a root this gate names anywhere: a service here answers only a
    # test that dialed a name inherited from outside the suite tree. Zero
    # connections is evidence about that name, not about every service the
    # host runs.
    sentinel = Sentinel(os.path.join(scratch.root, "not-a-suite-root"))
    try:
        ran_steps = []
        plan = [typescript_step()] if requested.typescript_only else steps()
        try:
            for index, step in enumerate(plan):
                ran_steps.append(step)
                step.execute(pool, settings, index)
        finally:
            # Capture the host's state whatever the steps did: a step that
            # raised must not also cost the preservation comparison.
            after = host_daemons(control)
        failed_steps, blocked = report(ran_steps, invocation, before, after,
                                       sentinel)
        if failed_steps or sentinel.connections or \
                preservation(before, after)[0] != "verified":
            print()
            print("validation failed")
            return 1
        if blocked:
            print()
            print("validation incomplete: %d case(s) reported a blocked "
                  "prerequisite" % len(blocked))
            return 2
        print()
        print("every step passed on this host")
        return 0
    finally:
        sentinel.close()
        scratch.cleanup()


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
