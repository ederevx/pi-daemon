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
from dataclasses import replace

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(REPO, "pi", "lib"))

from kit import verify  # noqa: E402

# What this gate runs must be the kit its owner published, decided before
# any module of it - or of the suite that uses it - is imported.
verify.verify(os.path.join(REPO, "tests", "kit"))

from kit import configuration  # noqa: E402
from kit import manifest  # noqa: E402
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
    documents are the step's counts, not a subtraction from its exit code.
    """

    def __init__(self, name, command=(), suite=False, exclusive=False):
        self.name = name
        self.command = tuple(command)
        self.suite = suite
        # A step that schedules work of its own cannot share the run's
        # queue: nested pools would start more jobs than the host allows.
        self.exclusive = exclusive
        self.returncode = 0
        self.ran = 0
        self.unsupported = []
        self.blocked = []
        self.kept = None
        self.plan_error = None
        # Case failures a suite measured, and everything else that went
        # wrong: a run reports both, and only the first is a test result.
        self.failed = []
        self.infrastructure = []
        self._measured = []
        self._passed = 0

    def prepare(self, pool, settings):
        """The jobs this step submits, numbered from zero.

        A step whose own prerequisite is unavailable records the one case
        that says so here and submits nothing: an incomplete run reports
        what it could not do instead of failing for trying.
        """
        return self.jobs(settings)

    def held(self):
        """Outcomes this step owns outside the batch the run hands back."""
        return ()

    def jobs(self, settings):
        """The jobs this step runs, numbered from zero."""
        return (result.Job(index=0, name=self.name, command=self.command,
                           cwd=REPO, timeout_seconds=settings.timeout),)

    def report(self, pool, outcomes):
        """Print this step's own output and read it, and return that output.

        The trees belong to the run, not to the step: `GateExecution`
        releases them between this and `finish`, so a step is judged only
        once nothing the run still holds can change the verdict.
        """
        outcomes = tuple(outcomes)
        print(f"== {self.name} ==")
        if self.plan_error is not None:
            print("could not plan: %s" % (self.plan_error,))
            self.infrastructure.append(
                "could not plan: %s" % (self.plan_error,))
        output = "".join(self._replay(outcome) for outcome in outcomes)
        self.accept(outcomes)
        return output

    def finish(self, output):
        """Judge this step, now that the run has released what it held."""
        if self.suite and self.ran == 0 and not self.failed \
                and not self.infrastructure:
            # A suite that reports no count is a step whose coverage nobody
            # measured, whatever its exit code said.
            self.infrastructure.append("no test count reported")
        print()
        for note in self.infrastructure:
            print("  problem: %s" % (note,))
        ok = (self.returncode == 0 and not self.failed
              and not self.infrastructure)
        print(f"{self.name}: ok" if ok
              else f"{self.name}: FAILED ({self.returncode})")
        if not ok:
            # The job trees go away with the run, so a failure's own output
            # is copied out: a report that names a failure and cannot show
            # it leaves the next reader to guess.
            self.kept = _keep_logs(self.name, len(self.failed), output)
            print("output kept: " + self.kept)
        return ok

    def accept(self, outcomes):
        """Read every outcome, in job order, into this step's counts."""
        for outcome in outcomes:
            if outcome.job.kind == result.PREFLIGHT:
                self._answer(outcome)
            elif outcome.job.kind in result.STRUCTURED:
                self._measure(outcome)
            else:
                self._read(self._log(outcome))
        if self._measured:
            # The documents are the counts; the step never derives them.
            measured = result.combine(self._measured)
            self.ran = measured.ran
            self._passed = measured.passed
            self.failed.extend(measured.failed)
            for entry in measured.skipped:
                self._classify(entry.name, entry.kind, entry.reason)
            if self.summary:
                print("pi-ts-summary " + json.dumps(self._summary(measured)))
        self.returncode = next(
            (outcome.returncode or 1 for outcome in outcomes if outcome.failed),
            0)

    # A step whose documents other readers already counted may say so.
    summary = False

    def _summary(self, measured):
        """One suite total, in the shape a text reader of this log parses."""
        return {
            "ran": measured.ran,
            "passed": measured.passed,
            "failed": list(measured.failed),
            "skipped": ["%s: %s" % (entry.name, entry.reason)
                        for entry in measured.skipped],
        }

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

    def _measure(self, outcome):
        """One job's own document, and any problem its process reported."""
        try:
            measured = result.read_result(outcome)
        except ValueError as error:
            # No document: the job's own process is the only evidence there
            # is, and no case of it was measured at all.
            self.infrastructure.append("unreadable: %s" % (error,))
            print("  unreadable: %s" % (error,))
            return
        self._measured.append(measured)
        if outcome.error:
            # A document can be written and its process still misbehave: a
            # suite that measured something is not a containment pass.
            self.infrastructure.append(
                "%s: %s" % (outcome.job.name, outcome.error))

    def _answer(self, outcome):
        """The one suite-level answer: a case named for the suite, or none."""
        try:
            reason = typescript.read_preflight(outcome)
        except ValueError as error:
            self.infrastructure.append("unreadable: %s" % (error,))
            print("  unreadable: %s" % (error,))
            return
        if outcome.error:
            self.infrastructure.append(
                "%s: %s" % (outcome.job.name, outcome.error))
        if reason:
            self._blocked_suite(reason)

    def _blocked_suite(self, reason):
        """A suite-level prerequisite, as the suite's own measurement."""
        self._measured.append(result.SuiteResult(
            ran=1, passed=0, failed=(),
            skipped=(result.Skipped(
                name=SUITE_CASE, reason=reason,
                kind=result.BLOCKED, executed=True),)))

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
        if self._measured:
            return self._passed
        return max(0, self.ran - len(self.failed)
                   - len(self.unsupported) - len(self.blocked))


# The extension's own Node suite: its manifest, its harness, and the case
# that answers for a suite no host here can run as a whole.
MANIFEST = "manifest.txt"
SUITE_CASE = "extension suite"


class TypeScriptStep(Step):
    """The extension's Node files, one job each, after one decision.

    Whether the suite can run here at all is a suite-level question: asked
    here, in the planning phase before any file is submitted, a host without
    the extension's peers reports one blocked case instead of one per file.
    """

    summary = True

    def __init__(self, name, root, directory):
        super().__init__(name, suite=True)
        self.root = root
        self.directory = directory
        self.harness = os.path.join(directory, "harness.ts")
        self.asked = ()

    def prepare(self, pool, settings):
        names = manifest.load(os.path.join(self.directory, MANIFEST),
                              self.directory, typescript.SUFFIX)
        try:
            suite = typescript.TypeScriptSuite(
                self.root, self.harness, settings.timeout)
        except typescript.NodeUnavailable as error:
            # A prerequisite, not a verdict: no file can run without Node.
            self._blocked_suite(str(error))
            return ()
        self.asked = tuple(pool.run((suite.preflight_job(),)))
        if not self._may_run(self.asked[0]):
            return ()
        return suite.jobs(names)

    def report(self, pool, outcomes):
        """The suite-level answer is printed where it was asked: first."""
        return super().report(pool, self.asked + tuple(outcomes))

    def held(self):
        """The probe's own outcome: the run releases it with the batch."""
        return self.asked

    def _may_run(self, outcome):
        """Whether this host may run the suite: any reason at all refuses.

        A probe whose process failed wrote nothing it may be trusted for,
        and a document that does not parse is a refusal here and a failure
        in `accept`, so no file is ever submitted on a guess.
        """
        if outcome.failed:
            return False
        try:
            return not typescript.read_preflight(outcome)
        except ValueError:
            return False


class GateExecution:
    """One run of the plan: plan it, run it in one queue, read it back.

    Planning is a phase of its own because a suite-level prerequisite
    decides whether its files are submitted at all. Execution is one dense
    queue, so every runnable job shares the host's own ceiling instead of
    each step getting a pool of its own; a step that schedules work of its
    own runs alone after that queue has drained. Reading back is in plan
    order, so the report never depends on which worker finished first.
    """

    def __init__(self, plan, pool, settings):
        self.plan = tuple(plan)
        self.pool = pool
        self.settings = settings
        self.outcomes = {}
        self._shared = ()
        self._slices = {}
        self._exclusive = []
        self._pending = {}
        self._released = set()

    def run(self):
        """Plan, run, read back, and leave no job tree behind."""
        try:
            self.execute()
            self.report()
        finally:
            self._release_pending()

    def execute(self):
        """Plan every step, run the shared queue, then each exclusive step."""
        self._plan()
        if self._shared:
            shared = self.pool.run(self._shared)
            for step, (start, end) in self._slices.items():
                self._hold(step, tuple(shared[start:end]))
        for step, jobs in self._exclusive:
            self._hold(step, tuple(self.pool.run(jobs)) if jobs else ())
        return self.outcomes

    def report(self):
        """Every step's own outcomes, replayed in plan order.

        A step is judged only after its trees are back in the pool: a
        cleanup that fails is part of that verdict, not a footnote after it.
        """
        for step in self.plan:
            try:
                output = step.report(self.pool, self._pending.get(step, ()))
            finally:
                self._forget(step)
            step.finish(output)

    def _hold(self, step, outcomes):
        """Take ownership of the trees this step's jobs left behind."""
        self.outcomes[step] = outcomes
        self._pending[step] = outcomes

    def _forget(self, step):
        """Release one step's trees, and give up ownership of them."""
        for outcome in self._pending.pop(step, ()) + tuple(step.held()):
            self._release(step, outcome)

    def _release_pending(self):
        """Release whatever an interrupted report left behind, one at a time."""
        for step in list(self._pending):
            self._forget(step)

    def _release(self, step, outcome):
        """One job's tree back to the pool; a failure is that step's, named.

        One cleanup owner, and every tree attempted: a release that raises
        must neither hide the failure that interrupted the run nor stop the
        trees behind it from being reclaimed.
        """
        if id(outcome) in self._released:
            return
        self._released.add(id(outcome))
        try:
            self.pool.process.cleanup(outcome)
        except (OSError, ValueError) as error:
            step.infrastructure.append(
                "%s: cleanup: %s" % (outcome.job.name, error))

    def _plan(self):
        """Ask each step for its jobs, numbering the shared ones as they arrive."""
        shared = []
        for step in self.plan:
            self.outcomes[step] = ()
            self._pending[step] = ()
            try:
                planned = tuple(step.prepare(self.pool, self.settings))
            except (ValueError, OSError) as error:
                # A step that cannot even say what it would run is that
                # step's failure, named, not the run's.
                step.plan_error = "%s: %s" % (type(error).__name__, error)
                planned = ()
            if step.exclusive:
                self._exclusive.append((step, planned))
                continue
            start = len(shared)
            for job in planned:
                shared.append(replace(job, index=len(shared)))
            self._slices[step] = (start, len(shared))
        self._shared = tuple(shared)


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
    """The extension's Node suite, as its own manifest declares it."""
    return TypeScriptStep("extension tests (TS)", REPO,
                          os.path.join(REPO, "tests", "ts"))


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
        # These three schedule work of their own, so they run after the
        # shared queue: a pool inside a job would start more than the host
        # allows.
        Step("test kit tests", [python, "tests/kit_test.py"], suite=True,
             exclusive=True),
        Step("suite isolation test", [python, "tests/isolation_test.py", "-v"],
             suite=True),
        Step("gate execution tests",
             [python, "tests/gate_execution_test.py", "-v"], suite=True,
             exclusive=True),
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
    infrastructure = [(step, note) for step in ran_steps
                      for note in step.infrastructure]
    failed_steps = [step for step in ran_steps
                    if step.returncode != 0 or step.failed
                    or step.infrastructure]
    unsupported = [(step, case) for step in ran_steps
                   for case in step.unsupported]
    blocked = [(step, case) for step in ran_steps for case in step.blocked]
    tests = sum(step.ran for step in ran_steps if step.suite)
    checks = [step for step in ran_steps if not step.suite]
    silent = [step for step in ran_steps
              if step.returncode != 0 and not step.failed
              and not step.infrastructure]
    case_failures = sum(len(step.failed) for step in ran_steps)
    failures = (case_failures + len(infrastructure) + len(silent))
    passed = sum(step.passed for step in ran_steps)
    print("== validation report ==")
    print("command: " + invocation)
    print("passed: %d" % passed)
    print("failed: %d%s" % (failures, " - " if failures else ""))
    for step, note in infrastructure:
        print("  - %s: %s" % (step.name, note))
    for step in failed_steps:
        if step.returncode and not step.infrastructure:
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
             case_failures))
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
        execution = GateExecution(plan, pool, settings)
        try:
            ran_steps = list(plan)
            execution.run()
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
