#!/usr/bin/env python3
"""The scheduler's own regression suite: one process per file, bounded.

Every property the pool promises is proved here with a real child
process, not with a stub: two files overlap when the host allows it and
never when it does not, a vacant slot is refilled while a slow file is
still running, a job's environment and scratch tree are its own, a
failing, hanging or crashing file costs exactly one named outcome and
leaves no process behind, and the report is written in manifest order
however the workers finished.
"""

import json
import os
import shutil
import signal
import stat
import sys
import tempfile
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "pi", "lib"))

from kit import verify  # noqa: E402

# A copy that is not the published one must stop here, before any module
# of the scheduler or any case fixture is imported.
verify.verify(os.path.join(HERE, "kit"))

import isolation  # noqa: E402
import pi_platform  # noqa: E402
import publish_kit  # noqa: E402
from kit import (capacity, configuration, environment, manifest, pool,  # noqa: E402
                 process, process_containment, result, typescript, windows)

POSIX = os.name == "posix"

# Two files that must both be running before either may finish: the
# barrier is the file's own start count, so overlap is observed rather
# than inferred from timing.
BARRIER = """
import os, sys, time
from contextlib import contextmanager

name, events = sys.argv[1], sys.argv[2]
partners, wait = int(sys.argv[3]), float(sys.argv[4])
deadline = time.monotonic() + wait
lock = events + ".lock"

@contextmanager
def locked():
    while time.monotonic() < deadline:
        try:
            os.mkdir(lock)
        except FileExistsError:
            time.sleep(0.01)
            continue
        try:
            yield
        finally:
            os.rmdir(lock)
        return
    raise TimeoutError("event lock acquisition timed out")

with locked():
    with open(events, "a") as handle:
        handle.write("start %s %d\\n" % (name, os.getpid()))
while time.monotonic() < deadline:
    with locked():
        with open(events) as handle:
            starts = [line for line in handle if line.startswith("start ")]
        if len(starts) >= partners:
            with open(events, "a") as handle:
                handle.write("end %s %d\\n" % (name, os.getpid()))
            sys.exit(0)
    time.sleep(0.01)
sys.exit(3)
"""

# One event stream for the whole pool: a serial run must show each file's
# end before the next file's start.
MARKED = """
import sys, time
name, events, hold = sys.argv[1], sys.argv[2], float(sys.argv[3])
with open(events, "a") as handle:
    handle.write("start %s\\n" % (name,))
time.sleep(hold)
with open(events, "a") as handle:
    handle.write("end %s\\n" % (name,))
"""

# The slow file leaves its slot only when the third file runs: a static
# partition would deadlock it.
CHAIN_SLOW = """
import os, sys, time
marker, out = sys.argv[1], sys.argv[2]
deadline = time.time() + 15.0
while time.time() < deadline and not os.path.exists(marker):
    time.sleep(0.01)
with open(out, "w") as handle:
    handle.write("saw marker" if os.path.exists(marker) else "no marker")
sys.exit(0 if os.path.exists(marker) else 3)
"""

CHAIN_MARKER = """
import sys
open(sys.argv[1], "w").close()
"""

DUMP = """
import json, os, sys
with open(sys.argv[1], "w") as handle:
    json.dump({name: os.environ.get(name) for name in sys.argv[2:]}, handle)
"""

# Both files write, then wait for each other, then read their own file: a
# shared directory cannot satisfy the read.
TWO_PHASE = """
import os, sys, time
name, ready, wait = sys.argv[1], sys.argv[2], float(sys.argv[3])
path = os.path.join(os.environ["TMPDIR"], "same.txt")
with open(path, "w") as handle:
    handle.write(name)
open(os.path.join(ready, name), "w").close()
deadline = time.time() + wait
while time.time() < deadline and len(os.listdir(ready)) < 2:
    time.sleep(0.01)
if len(os.listdir(ready)) < 2:
    sys.exit(3)
with open(path) as handle:
    sys.exit(0 if handle.read() == name else 9)
"""

# The child refuses SIGTERM and says so once it is installed, so the test
# knows the resistant path was really exercised.
IGNORING_CHILD = """
import signal, sys, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
open(sys.argv[1], "w").close()
time.sleep(60)
"""

RESISTANT_LEADER = """
import os, subprocess, sys, time
child_script, ready, pids, hold = sys.argv[1:5]
grandchild = subprocess.Popen([sys.executable, child_script, ready])
deadline = time.time() + 10.0
while time.time() < deadline and not os.path.exists(ready):
    time.sleep(0.01)
if not os.path.exists(ready):
    sys.exit(4)
with open(pids, "w") as handle:
    handle.write("%d %d" % (os.getpid(), grandchild.pid))
time.sleep(float(hold))
"""

CRASHING_LEADER = RESISTANT_LEADER.replace("time.sleep(float(hold))", "sys.exit(1)")


WRITER = """
import json, os
with open(os.environ["PI_TEST_RESULT_FILE"], "w") as handle:
    json.dump({"ran": 1, "passed": 1, "failed": [], "skipped": []}, handle)
"""


def gone(pid):
    """Whether a process has left, without signalling it."""
    control = pi_platform.ProcessControl()
    for _ in range(200):
        if not control.pid_alive(pid):
            return True
        time.sleep(0.05)
    return False


def wait_for(predicate, seconds=15.0):
    """Poll a predicate of this test's own, bounded."""
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.01)
    return predicate()


class PoolFixture(unittest.TestCase):
    """A scratch root per test, removed however the test ends."""

    def setUp(self):
        self.scratch = tempfile.mkdtemp(
            prefix="pikit-test-", dir=isolation.host_scratch())

    def tearDown(self):
        shutil.rmtree(self.scratch, ignore_errors=True)

    def job(self, index, name, script, *arguments, timeout=30.0,
            kind=result.COMMAND):
        return result.Job(
            index=index, name=name,
            command=(sys.executable, "-c", script)
            + tuple(str(argument) for argument in arguments),
            cwd=self.scratch, timeout_seconds=timeout, kind=kind)

    def effective_workers(self):
        """What a pool would really run here, configured ceiling included."""
        return capacity.workers(64)

    def runner(self, settings=None, job_environment=None):
        return process.Process(
            self.scratch, settings=settings, job_environment=job_environment)

    def scripts(self, **scripts):
        """Fixture scripts written into the scratch tree, run by path."""
        written = {}
        for name, text in scripts.items():
            path = os.path.join(self.scratch, name + ".py")
            with open(path, "w", encoding="utf-8") as handle:
                handle.write(text)
            written[name] = path
        return written

    def run_pool(self, jobs, workers=None, settings=None, job_environment=None):
        one = pool.TestPool(
            workers, self.runner(settings, job_environment), settings)
        return one, one.run(jobs)

    def lines(self, path):
        if not os.path.exists(path):
            return []
        with open(path, encoding="utf-8") as handle:
            return [line.strip() for line in handle if line.strip()]


class CapacityTest(unittest.TestCase):
    """The ceiling is the host's, and a request may only lower it."""

    def test_workers_never_exceed_capacity(self):
        plain = configuration.Configuration()
        with mock.patch.object(capacity, "available", return_value=3):
            self.assertEqual(capacity.workers(10, None, plain), 3)
            self.assertEqual(capacity.workers(10, 2, plain), 2)
            self.assertEqual(capacity.workers(10, 99, plain), 3)

    def test_workers_never_exceed_file_count(self):
        plain = configuration.Configuration()
        with mock.patch.object(capacity, "available", return_value=8):
            self.assertEqual(capacity.workers(1, 8, plain), 1)
            self.assertEqual(capacity.workers(5, None, plain), 5)

    def test_an_invalid_request_is_refused(self):
        with mock.patch.object(capacity, "available", return_value=4):
            for refused in (0, -1, 2.5, "2", True):
                with self.assertRaises(ValueError):
                    capacity.workers(5, refused)
            for refused in (0, -1, True, 2.0):
                with self.assertRaises(ValueError):
                    capacity.workers(refused)

    def test_the_host_answers_with_its_own_ceiling(self):
        self.assertGreaterEqual(capacity.available(), 1)
        self.assertLessEqual(capacity.workers(1000), capacity.available())

    def test_linux_probe_failure_is_conservative(self):
        # The quota-aware probe is the only Linux answer worth trusting:
        # an affinity count can exceed the CPU quota it cannot see.
        with mock.patch.object(capacity.sys, "platform", "linux"), \
                mock.patch.object(capacity, "_probe_count", return_value=None):
            self.assertEqual(capacity.available(), 1)
        with mock.patch.object(capacity.sys, "platform", "darwin"), \
                mock.patch.object(capacity, "_library_count", return_value=7):
            self.assertEqual(capacity.available(), 7)

    def test_configured_jobs_limits_execution(self):
        settings = configuration.Configuration(jobs=1)
        with mock.patch.object(capacity, "available", return_value=8):
            self.assertEqual(capacity.workers(12, None, settings), 1)
            self.assertEqual(capacity.workers(12, 8, settings), 1)

    def test_operational_numbers_are_configuration(self):
        resolved = configuration.Configuration.from_environment({
            "PI_TEST_STOP_GRACE_SECONDS": "2",
            "PI_TEST_TIMEOUT_SECONDS": "45",
            "PI_TEST_JOBS": "3",
        })
        self.assertEqual((resolved.stop_grace, resolved.timeout, resolved.jobs),
                         (2.0, 45.0, 3))
        for refused in ("0", "-1", "1.5", "soon"):
            with self.assertRaises(ValueError):
                configuration.Configuration.from_environment({
                    "PI_TEST_STOP_GRACE_SECONDS": refused})


class JobContractTest(PoolFixture):
    """A job refuses what it cannot run, before anything is launched."""

    def test_invalid_job_indices_and_deadlines(self):
        for refused in (True, 0.0, -1, "0"):
            with self.assertRaises(ValueError):
                self.job(refused, "name", DUMP, "/dev/null")
        for refused in (0, -1, float("inf"), float("nan"), True):
            with self.assertRaises(ValueError):
                self.job(0, "name", DUMP, "/dev/null", timeout=refused)
        with self.assertRaises(ValueError):
            result.Job(index=0, name="name", command=(sys.executable,),
                       cwd="", timeout_seconds=5.0)

    def test_command_must_be_an_immutable_string_vector(self):
        for refused in ("python3", ["python3", "-V"], (1,), ("",)):
            with self.assertRaises(ValueError):
                result.Job(index=0, name="name", command=refused,
                           cwd=self.scratch, timeout_seconds=5.0)
        with self.assertRaises(ValueError):
            result.Job(index=0, name="name", command=(sys.executable, "a\0b"),
                       cwd=self.scratch, timeout_seconds=5.0)

    def test_job_name_cannot_escape_scratch(self):
        one, outcomes = self.run_pool(
            [self.job(0, "../../outside", DUMP, "seen.json", "HOME")], 1)
        outcome = outcomes[0]
        self.assertTrue(outcome.scratch_path.startswith(self.scratch))
        self.assertEqual(os.path.dirname(outcome.log_path), outcome.scratch_path)
        self.assertEqual(os.path.dirname(outcome.result_path),
                         outcome.scratch_path)
        self.assertFalse(os.path.exists(
            os.path.join(os.path.dirname(self.scratch), "outside.log")))


class OverlapTest(PoolFixture):
    """Two files run at once when the host allows it, and never otherwise."""

    def test_parallel_files_overlap(self):
        if self.effective_workers() < 2:
            self.skipTest("this host allows one test file at a time")
        events = os.path.join(self.scratch, "events")
        jobs = [self.job(index, "file-%d" % index, BARRIER,
                         "file-%d" % index, events, 2, 20.0)
                for index in (0, 1)]
        one, outcomes = self.run_pool(jobs, 2)
        self.assertEqual([outcome.status for outcome in outcomes],
                         ["passed", "passed"])
        self.assertEqual(one.peak, 2)
        trace = [line.split() for line in self.lines(events)]
        self.assertEqual([entry[0] for entry in trace],
                         ["start", "start", "end", "end"])
        started = {entry[2] for entry in trace[:2]}
        ended = {entry[2] for entry in trace[2:]}
        self.assertEqual(len(started), 2)
        self.assertEqual(started, ended)

    def test_single_slot_is_serial(self):
        events = os.path.join(self.scratch, "events")
        jobs = [self.job(index, "file-%d" % index, MARKED, "file-%d" % index,
                         events, 0.15) for index in (0, 1)]
        one, outcomes = self.run_pool(jobs, 1)
        self.assertEqual(one.peak, 1)
        self.assertEqual([outcome.status for outcome in outcomes],
                         ["passed", "passed"])
        trace = self.lines(events)
        self.assertEqual(len(trace), 4)
        self.assertTrue(trace[0].startswith("start file-0"))
        self.assertTrue(trace[1].startswith("end file-0"))
        # The second file cannot start before the first one ended.
        self.assertEqual(trace, ["start file-0", "end file-0",
                                 "start file-1", "end file-1"])

    def test_pool_clamps_an_oversized_direct_request(self):
        jobs = [self.job(index, "file-%d" % index, MARKED,
                         "file-%d" % index, os.path.join(self.scratch, "e"), 0.01)
                for index in range(12)]
        one, outcomes = self.run_pool(
            jobs, 10_000, settings=configuration.Configuration())
        self.assertEqual(one.workers, min(12, capacity.available()))
        self.assertLessEqual(one.peak, one.workers)
        self.assertEqual([outcome.status for outcome in outcomes],
                         ["passed"] * 12)

    def test_queue_refills_before_the_slowest_finishes(self):
        if self.effective_workers() < 2:
            self.skipTest("a refill needs a second slot to refill")
        marker = os.path.join(self.scratch, "marker")
        seen = os.path.join(self.scratch, "seen")
        jobs = [
            self.job(0, "slow", CHAIN_SLOW, marker, seen),
            self.job(1, "quick", "import sys; sys.exit(0)"),
            self.job(2, "marker", CHAIN_MARKER, marker),
        ]
        one, outcomes = self.run_pool(jobs, 2)
        # A static partition would leave "marker" behind "slow" forever.
        self.assertEqual([outcome.status for outcome in outcomes],
                         ["passed"] * 3)
        self.assertEqual(one.peak, 2)
        with open(seen, encoding="utf-8") as handle:
            self.assertEqual(handle.read(), "saw marker")

    def test_replay_uses_manifest_order(self):
        if self.effective_workers() < 3:
            self.skipTest("three files must run at once to finish out of order")
        order = os.path.join(self.scratch, "order")
        holds = {0: 0.25, 1: 0.02, 2: 0.12}
        jobs = [self.job(index, "file-%d" % index, MARKED,
                         "file-%d" % index, order, hold)
                for index, hold in holds.items()]
        _, outcomes = self.run_pool(jobs, 3)
        self.assertEqual([outcome.job.index for outcome in outcomes], [0, 1, 2])
        finished = [line.split()[1] for line in self.lines(order)
                    if line.startswith("end ")]
        self.assertNotEqual(finished, [outcome.job.name for outcome in outcomes])


class IsolationTest(PoolFixture):
    """A job's environment and scratch tree are its own."""

    def test_environment_is_private(self):
        policy = isolation.policy()
        names = list(policy.root_variables()) + list(environment.LIVE)
        seeded = {name: "/live/%s" % (name,) for name in environment.LIVE}
        seeded["PI_SERVICES_DIR"] = "/live/services"
        seeded["PI_DAEMON_STATE_DIR"] = "/live/state"
        seeded["PI_DAEMON_RUNTIME_DIR"] = "/live/runtime"
        marks = [os.path.join(self.scratch, "seen-%d" % index)
                 for index in (0, 1)]
        with mock.patch.dict(os.environ, seeded):
            jobs = [self.job(index, "file-%d" % index, DUMP, marks[index],
                             *names) for index in (0, 1)]
            _, outcomes = self.run_pool(jobs, 2, job_environment=policy)
            self.assertEqual([outcome.status for outcome in outcomes],
                             ["passed", "passed"])
            self.assertEqual(os.environ["PI_SERVICES_DIR"], "/live/services")
            self.assertEqual(os.environ["PI_HOSTED"], "/live/PI_HOSTED")
        seen = []
        for path in marks:
            with open(path, encoding="utf-8") as handle:
                seen.append(json.load(handle))
        for name in policy.root_variables():
            self.assertTrue(seen[0][name].startswith(self.scratch), name)
            self.assertTrue(seen[1][name].startswith(self.scratch), name)
            self.assertNotEqual(seen[0][name], seen[1][name], name)
        for name in environment.LIVE:
            self.assertEqual(seen[0][name], None, name)
            self.assertEqual(seen[1][name], None, name)

    def test_scratch_is_private(self):
        if self.effective_workers() < 2:
            self.skipTest("two files must run at once to race for one name")
        ready = os.path.join(self.scratch, "ready")
        os.makedirs(ready)
        jobs = [self.job(index, "file-%d" % index, TWO_PHASE,
                         "job-%d" % index, ready, 10.0) for index in (0, 1)]
        _, outcomes = self.run_pool(jobs, 2)
        self.assertEqual([outcome.returncode for outcome in outcomes], [0, 0])

    def test_adapter_cannot_restore_live_roots(self):
        for refusal in ({"HOME": "/tmp"}, {"PI_DAEMON_ENDPOINT": "/live"},
                        {"TMPDIR": "/tmp"}, {"PI_DAEMON_STATE_DIR": "/live"}):
            policy = environment.JobEnvironment(
                roots={"daemon-state": ("PI_DAEMON_STATE_DIR",)},
                extra=lambda directory, add=refusal: add)
            with self.assertRaisesRegex(ValueError, "an adapter may not set"):
                policy.build(self.scratch)

    def test_adapter_rejects_pair_iterables(self):
        policy = environment.JobEnvironment(
            extra=lambda directory: [("HOME", "/live/home")])
        with self.assertRaisesRegex(ValueError, "environment mapping"):
            policy.build(self.scratch)

    def test_inherited_protected_names_go_whatever_their_spelling(self):
        policy = environment.JobEnvironment()
        built = policy.build(
            self.scratch, {"HOME": "/live/home", "TMPDIR": "/live/temp"})
        self.assertNotIn("/live/home", built.values())
        self.assertNotIn("/live/temp", built.values())
        if os.name == "nt":
            built = policy.build(self.scratch, {"Home": "/live/home"})
            self.assertNotIn("/live/home", built.values())

    def test_a_root_cannot_reintroduce_a_live_identity(self):
        with self.assertRaisesRegex(ValueError, "protected variable"):
            environment.JobEnvironment(roots={"endpoint": ("PI_DAEMON_ENDPOINT",)})
        with self.assertRaisesRegex(ValueError, "duplicate environment root"):
            environment.JobEnvironment(roots={"home": ("HOME",)})

    def test_environment_setup_failure_releases_scratch(self):
        def broken(directory):
            raise OSError("no environment today")

        one = self.runner(job_environment=environment.JobEnvironment(
            extra=broken))
        outcome = one.execute(self.job(0, "file", DUMP, "seen.json"))
        self.assertTrue(outcome.failed)
        self.assertIn("no environment today", outcome.error)
        self.assertEqual(outcome.scratch_path, "")
        self.assertEqual(
            [entry for entry in os.listdir(self.scratch)
             if entry.startswith(process.SCRATCH_PREFIX)], [])


class ContainmentTest(PoolFixture):
    """A bad file costs one outcome, and never leaves a process behind."""

    def test_failed_file_does_not_cancel_queue(self):
        jobs = [
            self.job(0, "passes", "import sys; sys.exit(0)"),
            self.job(1, "fails", "import sys; sys.exit(1)"),
            self.job(2, "passes-again", "import sys; sys.exit(0)"),
        ]
        _, outcomes = self.run_pool(jobs, 2)
        self.assertEqual([outcome.status for outcome in outcomes],
                         ["passed", "failed", "passed"])

    @unittest.skipUnless(POSIX, "a signal's name and code are POSIX")
    def test_signal_is_reported_once(self):
        jobs = [self.job(0, "shot",
                         "import os, signal; os.kill(os.getpid(), signal.SIGTERM)")]
        _, outcomes = self.run_pool(jobs, 1)
        one = outcomes[0]
        self.assertTrue(one.failed)
        self.assertEqual(one.returncode, -signal.SIGTERM)
        self.assertIn("SIGTERM", one.error)

    def test_a_job_that_cannot_start_is_one_failure(self):
        jobs = [result.Job(index=0, name="absent", cwd=self.scratch,
                           command=(os.path.join(self.scratch, "no-such"),),
                           timeout_seconds=5.0)]
        _, outcomes = self.run_pool(jobs, 1)
        self.assertTrue(outcomes[0].failed)
        self.assertIn("could not start", outcomes[0].error)

    def tree_job(self, index, name, leader, *arguments, timeout=30.0):
        return result.Job(
            index=index, name=name,
            command=(sys.executable, leader)
            + tuple(str(argument) for argument in arguments),
            cwd=self.scratch, timeout_seconds=timeout)

    def test_timeout_reaps_descendants(self):
        written = self.scripts(child=IGNORING_CHILD, leader=RESISTANT_LEADER)
        ready = os.path.join(self.scratch, "child-ready")
        pids = os.path.join(self.scratch, "pids")
        jobs = [self.tree_job(0, "hangs", written["leader"], written["child"],
                              ready, pids, 60, timeout=1.5)]
        _, outcomes = self.run_pool(jobs, 1)
        one = outcomes[0]
        self.assertTrue(one.failed)
        self.assertIn("deadline", one.error)
        self.assertTrue(
            os.path.exists(ready),
            "the resistant child never acknowledged its handler")
        with open(pids, encoding="utf-8") as handle:
            leader, child = (int(value) for value in handle.read().split())
        self.assertTrue(gone(child), "the resistant child outlived its tree")
        self.assertTrue(gone(leader), "the leader outlived its deadline")

    def test_crashed_leader_does_not_leave_descendants(self):
        written = self.scripts(child=IGNORING_CHILD, leader=CRASHING_LEADER)
        ready = os.path.join(self.scratch, "child-ready")
        pids = os.path.join(self.scratch, "pids")
        jobs = [self.tree_job(0, "crashes", written["leader"],
                              written["child"], ready, pids, 0)]
        _, outcomes = self.run_pool(jobs, 1)
        self.assertEqual(outcomes[0].returncode, 1)
        self.assertTrue(os.path.exists(ready))
        with open(pids, encoding="utf-8") as handle:
            leader, child = (int(value) for value in handle.read().split())
        self.assertTrue(gone(child), "a crashed leader left its child running")
        self.assertTrue(gone(leader))

    def test_cleanup_refuses_another_supervisors_allocation(self):
        one, other = self.runner(), self.runner()
        outcome = one.execute(self.job(0, "file", "import sys; sys.exit(0)"))
        with self.assertRaises(ValueError):
            other.cleanup(outcome)
        self.assertTrue(os.path.isdir(outcome.scratch_path))
        one.cleanup(outcome)
        self.assertFalse(os.path.exists(outcome.scratch_path))

    def test_runtime_error_during_environment_setup_releases_scratch(self):
        def broken(directory):
            raise RuntimeError("adapter defect")

        one = self.runner(
            job_environment=environment.JobEnvironment(extra=broken))
        outcome = one.execute(self.job(0, "file", "import sys; sys.exit(0)"))
        self.assertTrue(outcome.failed)
        self.assertIn("adapter defect", outcome.error)
        self.assertEqual(
            [entry for entry in os.listdir(self.scratch)
             if entry.startswith(process.SCRATCH_PREFIX)], [])

    def test_wait_failure_still_releases_containment(self):
        def failing(self_, deadline, grace):
            raise process_containment.ContainmentFailure("no wait today")

        one = self.runner()
        with mock.patch.object(process_containment.Containment, "wait", failing):
            outcome = one.execute(
                self.job(0, "file", "import sys; sys.exit(0)"))
        self.assertTrue(outcome.failed)
        self.assertIn("no wait today", outcome.error)
        one.cleanup(outcome)
        self.assertFalse(os.path.exists(outcome.scratch_path))

    def test_sweep_failure_preserves_the_original_process_error(self):
        def failing(self_, grace):
            raise process_containment.ContainmentFailure("cannot sweep")

        one = self.runner()
        with mock.patch.object(process_containment.Containment, "sweep", failing):
            outcome = one.execute(self.job(
                0, "hangs", "import time; time.sleep(5)", timeout=0.3))
        self.assertIn("deadline", outcome.error)
        self.assertIn("cannot sweep", outcome.error)

    def test_cleanup_removal_failure_keeps_ownership(self):
        one = self.runner()
        outcome = one.execute(self.job(0, "file", "import sys; sys.exit(0)"))
        with mock.patch.object(process.shutil, "rmtree",
                               side_effect=PermissionError("removal refused")):
            with self.assertRaises(PermissionError):
                one.cleanup(outcome)
        self.assertTrue(os.path.isdir(outcome.scratch_path))
        one.cleanup(outcome)
        self.assertFalse(os.path.exists(outcome.scratch_path))

    @unittest.skipUnless(os.name == "nt", "the read-only attribute is Windows-only")
    def test_cleanup_removes_read_only_file(self):
        one = self.runner()
        outcome = one.execute(self.job(0, "file", "import sys; sys.exit(0)"))
        target = os.path.join(outcome.scratch_path, "read-only")
        with open(target, "w") as handle:
            handle.write("")
        os.chmod(target, stat.S_IREAD)
        self.assertTrue(
            os.lstat(target).st_file_attributes & stat.FILE_ATTRIBUTE_READONLY)
        one.cleanup(outcome)
        self.assertFalse(os.path.exists(outcome.scratch_path))

    def launch_incompletely(self, api):
        """Drive the real Containment through a scripted Windows launch."""
        def start(command, cwd, environment_map, log, poll, grace):
            return windows.launch(
                api, command, cwd, environment_map, log, grace, poll)

        return mock.patch.object(
            process_containment.Containment, "start", start)

    def test_unconfirmed_rollback_recovers_the_unassigned_child(self):
        api = ScriptedWindowsApi([False, True], [False, True])
        with self.launch_incompletely(api):
            outcome = self.runner().execute(
                self.job(0, "file", "import sys; sys.exit(0)"))
        # The first attempt failed; the recovery ended it and released all.
        self.assertEqual(api.terminate_attempts, 2)
        self.assertEqual(api.wait_attempts, 2)
        self.assertIn("IncompleteRollback", outcome.error)
        self.assertNotIn("unconfirmed", outcome.error)
        self.assertEqual(sorted(set(api.closed)), [101, 201, 202])
        self.assertTrue(os.path.isdir(outcome.scratch_path))

    def test_unconfirmed_rollback_that_cannot_recover_keeps_ownership(self):
        api = ScriptedWindowsApi([False, False], [False, False])
        runner = self.runner()
        with self.launch_incompletely(api):
            outcome = runner.execute(
                self.job(0, "file", "import sys; sys.exit(0)"))
        self.assertEqual(api.terminate_attempts, 2)
        self.assertEqual(api.wait_attempts, 2)
        self.assertIn("process termination remains unconfirmed", outcome.error)
        # Nothing was released, and the tree that stands for it is refused.
        self.assertEqual(api.closed, [])
        self.assertTrue(os.path.isdir(outcome.scratch_path))
        with self.assertRaisesRegex(ValueError, "unconfirmed"):
            runner.cleanup(outcome)

    def test_close_failure_preserves_outcome_and_scratch(self):
        def failing(self_):
            raise process_containment.ContainmentFailure("cannot close")

        one = self.runner()
        with mock.patch.object(process_containment.Containment, "close", failing):
            outcome = one.execute(
                self.job(0, "file", "import sys; sys.exit(0)"))
        self.assertIn("containment close", outcome.error)
        self.assertEqual(outcome.returncode, 0)
        self.assertTrue(os.path.isdir(outcome.scratch_path))
        self.assertTrue(os.path.isfile(outcome.log_path))

    def test_cleanup_failure_is_reported_with_its_owned_path(self):
        one = self.runner()
        outcome = one.execute(self.job(0, "file", "import sys; sys.exit(0)"))
        one.cleanup(outcome)
        with self.assertRaises(ValueError) as raised:
            one.cleanup(outcome)
        self.assertIn(outcome.scratch_path, str(raised.exception))

    def test_configured_jobs_reach_the_executor(self):
        settings = configuration.Configuration(jobs=1)
        jobs = [self.job(index, "file-%d" % index, "import sys; sys.exit(0)")
                for index in range(4)]
        one, outcomes = self.run_pool(jobs, None, settings=settings)
        self.assertEqual(one.workers, 1)
        self.assertEqual(one.peak, 1)
        self.assertEqual([outcome.status for outcome in outcomes],
                         ["passed"] * 4)

    def test_empty_suite_and_sparse_indices_are_refused(self):
        one = self.runner()
        with self.assertRaises(ValueError):
            pool.TestPool(1, one).run([])
        jobs = [self.job(0, "one", "import sys; sys.exit(0)"),
                self.job(2, "two", "import sys; sys.exit(0)")]
        with self.assertRaises(ValueError):
            pool.TestPool(2, one).run(jobs)

    def test_cleanup_refuses_the_pool_root(self):
        one = self.runner()
        outcome = result.Outcome(
            job=self.job(0, "file", "import sys; sys.exit(0)"),
            returncode=0, scratch_path=self.scratch)
        with self.assertRaises(ValueError):
            one.cleanup(outcome)
        self.assertTrue(os.path.isdir(self.scratch))


class ResultTest(PoolFixture):
    """A result that contradicts its own cases is refused."""

    def test_a_consistent_result_survives_a_round_trip(self):
        document = result.SuiteResult(
            ran=3, passed=1, failed=("broken",),
            skipped=(result.Skipped(name="win", reason="POSIX only",
                                    executed=True),)).validate().document()
        self.assertEqual(result.SuiteResult.parse(document).ran, 3)

    def test_counts_that_do_not_add_up_are_refused(self):
        for wrong in (
            result.SuiteResult(ran=2, passed=1),
            result.SuiteResult(ran=1, passed=2),
            result.SuiteResult(ran=-1, passed=0),
        ):
            with self.assertRaises(ValueError):
                wrong.validate()
        with self.assertRaises(ValueError):
            result.Skipped("a", "b", "other")

    def test_a_registration_only_skip_does_not_count_as_ran(self):
        document = {
            "ran": 0, "passed": 0, "failed": [],
            "skipped": [{"name": "n/a", "reason": "Windows only",
                         "kind": "unsupported", "executed": False}],
        }
        self.assertEqual(result.SuiteResult.parse(document).ran, 0)

    def test_result_rejects_missing_and_coerced_fields(self):
        good = {"ran": 1, "passed": 1, "failed": [], "skipped": []}
        for refused in (
            {},
            dict(good, extra=1),
            {"ran": "1", "passed": 1, "failed": [], "skipped": []},
            {"ran": 1, "passed": 1, "failed": (), "skipped": []},
            {"ran": 1, "passed": 1, "failed": [], "skipped": [{}]},
            {"ran": 1, "passed": 1, "failed": [], "skipped": [
                {"name": "a", "reason": "b", "kind": "unsupported",
                 "executed": "false"}]},
            {"ran": 1, "passed": 1, "failed": [], "skipped": [
                {"name": "a", "reason": "b", "kind": "other",
                 "executed": False}]},
        ):
            with self.assertRaises(ValueError):
                result.SuiteResult.parse(refused)

    def test_result_path_is_available_to_the_worker(self):
        jobs = [self.job(0, "file", WRITER, kind=result.TYPESCRIPT)]
        _, outcomes = self.run_pool(jobs, 1)
        outcome = outcomes[0]
        self.assertEqual(outcome.status, "passed")
        self.assertEqual(os.path.dirname(outcome.result_path),
                         outcome.scratch_path)
        self.assertEqual(result.read_result(outcome).passed, 1)

    def test_read_result_rejects_a_missing_document(self):
        for script, expected in (
            ("import sys; sys.exit(0)", "left no result document"),
            ("open(__import__('os').environ['PI_TEST_RESULT_FILE'], 'w')"
             ".write('not json')", "unreadable result"),
            ("open(__import__('os').environ['PI_TEST_RESULT_FILE'], 'w')"
             ".write('{\"ran\":0,\"passed\":0,\"failed\":[],\"skipped\":[]}')",
             "declared no cases"),
        ):
            jobs = [self.job(0, "file", script, kind=result.TYPESCRIPT)]
            _, outcomes = self.run_pool(jobs, 1)
            with self.assertRaises(ValueError) as raised:
                result.read_result(outcomes[0])
            self.assertIn(expected, str(raised.exception))

    def test_combine_preserves_every_skip_class(self):
        combined = result.combine([
            result.SuiteResult(ran=2, passed=1, failed=("broken",)),
            result.SuiteResult(ran=1, passed=0, skipped=(
                result.Skipped("blocked case", "blocked: no peer",
                               result.BLOCKED, executed=True),)),
            result.SuiteResult(ran=0, passed=0, skipped=(
                result.Skipped("windows case", "Windows only"),)),
        ])
        self.assertEqual((combined.ran, combined.passed, combined.failed),
                         (3, 1, ("broken",)))
        self.assertEqual([entry.kind for entry in combined.skipped],
                         [result.BLOCKED, result.UNSUPPORTED])


# A harness in the shape the extension repositories use: a registry of
# cases, one kind of declaration for a case that never runs here, and the
# counts the worker writes out.
HARNESS_TS = """
type Case = { name: string; fn: () => void | Promise<void> };
type Skipped = { name: string; reason: string; kind: "unsupported"; executed: boolean };
type Report = { ran: number; passed: number; failed: string[]; skipped: Skipped[] };

class Registry {
	private readonly cases: Case[] = [];
	private readonly skipped: Skipped[] = [];

	register(name: string, fn: () => void | Promise<void>): void {
		this.cases.push({ name, fn });
	}

	unsupported(name: string, reason: string): void {
		this.skipped.push({ name, reason, kind: "unsupported", executed: false });
	}

	async runAll(): Promise<Report> {
		let passed = 0;
		const failed: string[] = [];
		for (const one of this.cases) {
			try {
				await one.fn();
				passed += 1;
			} catch {
				failed.push(one.name);
			}
		}
		const executed = this.skipped.filter((entry) => entry.executed).length;
		return { ran: passed + failed.length + executed, passed, failed, skipped: this.skipped };
	}
}

export const registry = new Registry();

export function test(name: string, fn: () => void | Promise<void>) {
	registry.register(name, fn);
}

export function testUnsupported(name: string, reason: string) {
	registry.unsupported(name, reason);
}

export function cleanupScratch() {}
"""

# Two cases pass, one fails and one is declared unsupported at registration:
# the document must say so, and the file must exit nonzero.
SPEC_TS = """
import { test, testUnsupported } from "./harness.ts";

test("adds", () => {
	if (1 + 1 !== 2) throw new Error("arithmetic");
});
test("subtracts", () => {
	if (3 - 1 !== 2) throw new Error("arithmetic");
});
test("fails on purpose", () => {
	throw new Error("deliberate");
});
testUnsupported("needs another platform", "not on this host");
"""

# The first case waits on an unref'd timer and the second never settles:
# only the worker's referenced port keeps the process alive long enough
# for the timer to fire, and only the supervisor's deadline ends the rest.
WAITING_TS = """
import { test } from "./harness.ts";

test("waits on an unref'd timer", async () => {
	await new Promise((resolve) => setTimeout(resolve, 300).unref());
});
"""

HANGING_TS = """
import { test } from "./harness.ts";

test("never settles", () => new Promise(() => undefined));
"""

# A registry that reports nothing has reported no suite.
EMPTY_HARNESS_TS = """
export const registry = {
	async runAll() {
		return { ran: 0, passed: 0, failed: [], skipped: [] };
	},
};
"""

# A harness that says why it cannot run here is asked before the file
# loads, so the prerequisite is one blocked case, never a crash.
PREFLIGHT_HARNESS_TS = """
export const registry = {
	async runAll() {
		throw new Error("the file must not be loaded");
	},
};

export function preflight() {
	return "blocked: no peer is linked into this checkout";
}
"""

# A harness that answers the suite-level question while holding a handle the
# answer does not need: the probe must end on its own document.
PROBE_HARNESS_TS = """
export function suitePreflight(): string | undefined {
	setInterval(() => {}, 1000);
	return undefined;
}
"""

PREFLIGHT_SPEC_TS = """
throw new Error("the file must not be loaded");
"""

EMPTY_SPEC_TS = """
export {};
"""

# The file lives in tests/ts and still runs from the repository root: the
# working directory is the child's, and the log proves what it was.
CWD_TS = """
import { test } from "./harness.ts";

console.log("cwd=" + process.cwd());

test("knows its working directory", () => {
	if (process.cwd().length === 0) throw new Error("no cwd");
});
"""

# A sibling import proves the module is loaded from its own directory, as
# discovery loads it.
UNITTEST_HELPER = """
VALUE = 2
"""

UNITTEST_MODULE = """
import unittest

import helper


class Fixture(unittest.TestCase):
    def test_passes(self):
        self.assertEqual(helper.VALUE, 2)

    def test_fails(self):
        self.fail("deliberate")

    @unittest.skip("not on this host")
    def test_skipped(self):
        pass
"""

UNITTEST_EXPECTATIONS = """
import unittest


class Fixture(unittest.TestCase):
    @unittest.expectedFailure
    def test_expected(self):
        self.fail("known")

    @unittest.expectedFailure
    def test_unexpected(self):
        pass
"""

UNITTEST_BROKEN = """
import no_such_sibling_at_all  # noqa: F401
"""

# Two failed subtests are one failing case, and the pass beside it keeps
# its credit: subtracting callbacks would report a negative total.
UNITTEST_SUBTESTS = """
import unittest


class Fixture(unittest.TestCase):
    def test_passes(self):
        self.assertTrue(True)

    def test_examples(self):
        for value in (1, 2):
            with self.subTest(value=value):
                self.fail("deliberate %d" % value)
"""

UNITTEST_SETUP_CLASS = """
import unittest


class Fixture(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        raise RuntimeError("class fixture broke")

    def test_never_runs(self):
        pass
"""

UNITTEST_SETUP_MODULE = """
import unittest


def setUpModule():
    raise RuntimeError("module fixture broke")


class Fixture(unittest.TestCase):
    def test_never_runs(self):
        pass
"""

# A teardown error belongs to the case that ran, not to a second one.
UNITTEST_TEARDOWN = """
import unittest


class Fixture(unittest.TestCase):
    def tearDown(self):
        raise RuntimeError("teardown broke")

    def test_would_pass(self):
        pass
"""

UNITTEST_CLASS_SKIP = """
import unittest


@unittest.skip("not on this host")
class Fixture(unittest.TestCase):
    def test_skipped(self):
        pass

    def test_also_skipped(self):
        pass
"""

UNITTEST_SETUP_CLASS_SKIP = """
import unittest


class Fixture(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        raise unittest.SkipTest("class fixture skipped")

    def test_never_runs(self):
        pass
"""

UNITTEST_SETUP_MODULE_SKIP = """
import unittest


def setUpModule():
    raise unittest.SkipTest("module fixture skipped")


class Fixture(unittest.TestCase):
    def test_never_runs(self):
        pass
"""

UNITTEST_SKIPPED_SUBTESTS = """
import unittest


class Fixture(unittest.TestCase):
    def test_examples(self):
        for value in (1, 2):
            with self.subTest(value=value):
                self.skipTest("not on this host")
"""

UNITTEST_SKIP_AND_FAILURE = """
import unittest


class Fixture(unittest.TestCase):
    def test_examples(self):
        with self.subTest(step="skip"):
            self.skipTest("not on this host")
        with self.subTest(step="fail"):
            self.fail("deliberate")
"""

UNITTEST_MODULE_SKIP = """
import unittest

raise unittest.SkipTest("needs a peer this host does not have")
"""

BOOTSTRAP = """
import sys

sys.path.insert(0, sys.argv[1])

from kit import verify

verify.verify(sys.argv[1])
print("started")
"""


class TypeScriptSuiteTest(PoolFixture):
    """Node files as jobs: one process each, and only measured counts."""

    def setUp(self):
        super().setUp()
        self.node = shutil.which("node")

    def write(self, name, text):
        path = os.path.join(self.scratch, name)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(text)
        return path

    def suite(self, harness):
        return typescript.TypeScriptSuite(
            self.scratch, harness, 120.0, executable=self.node)

    def test_jobs_run_one_file_each_under_the_hosts_node(self):
        if not self.node:
            self.skipTest("this host has no node")
        harness = self.write("harness.ts", HARNESS_TS)
        self.write("spec.test.ts", SPEC_TS)
        jobs = self.suite(harness).jobs(("spec.test.ts",), start=4)
        self.assertEqual(len(jobs), 1)
        one = jobs[0]
        self.assertEqual(one.index, 4)
        self.assertEqual(one.kind, result.TYPESCRIPT)
        self.assertEqual(one.name, "spec.test.ts")
        self.assertEqual(one.cwd, os.path.abspath(self.scratch))
        self.assertEqual(one.command[0], self.node)
        self.assertEqual(one.command[1:3], typescript.FLAGS)
        self.assertEqual(
            one.command[3], os.path.join(HERE, "kit", typescript.WORKER))
        self.assertEqual(one.command[4:], (
            harness, os.path.join(self.scratch, "spec.test.ts")))

    def test_a_file_reports_the_counts_it_measured(self):
        if not self.node:
            self.skipTest("this host has no node")
        harness = self.write("harness.ts", HARNESS_TS)
        self.write("spec.test.ts", SPEC_TS)
        _, outcomes = self.run_pool(self.suite(harness).jobs(("spec.test.ts",)))
        outcome = outcomes[0]
        self.assertEqual(outcome.returncode, 1)
        suite = result.read_result(outcome)
        self.assertEqual(suite.ran, 3)
        self.assertEqual(suite.passed, 2)
        self.assertEqual(suite.failed, ("fails on purpose",))
        self.assertEqual([entry.name for entry in suite.skipped],
                         ["needs another platform"])
        self.assertFalse(suite.skipped[0].executed)

    def test_a_report_of_no_cases_fails_its_file(self):
        if not self.node:
            self.skipTest("this host has no node")
        harness = self.write("harness.ts", EMPTY_HARNESS_TS)
        self.write("empty.test.ts", EMPTY_SPEC_TS)
        _, outcomes = self.run_pool(self.suite(harness).jobs(("empty.test.ts",)))
        with self.assertRaisesRegex(ValueError, "declared no cases"):
            result.read_result(outcomes[0])

    def test_files_come_from_the_harness_directory_not_the_working_one(self):
        if not self.node:
            self.skipTest("this host has no node")
        root = os.path.join(self.scratch, "repo")
        inner = os.path.join(root, "tests", "ts")
        os.makedirs(inner)
        harness = self.write(os.path.join("repo", "tests", "ts", "harness.ts"),
                             HARNESS_TS)
        self.write(os.path.join("repo", "tests", "ts", "cwd.test.ts"), CWD_TS)
        jobs = typescript.TypeScriptSuite(
            root, harness, 120.0, executable=self.node).jobs(("cwd.test.ts",))
        self.assertEqual(jobs[0].cwd, os.path.abspath(root))
        self.assertEqual(jobs[0].command[-1], os.path.join(inner, "cwd.test.ts"))
        _, outcomes = self.run_pool(jobs)
        with open(outcomes[0].log_path, encoding="utf-8") as handle:
            self.assertIn("cwd=" + os.path.abspath(root), handle.read())
        self.assertEqual(result.read_result(outcomes[0]).passed, 1)

    def test_a_case_waiting_on_an_unrefd_timer_still_reports(self):
        if not self.node:
            self.skipTest("this host has no node")
        harness = self.write("harness.ts", HARNESS_TS)
        self.write("wait.test.ts", WAITING_TS)
        _, outcomes = self.run_pool(self.suite(harness).jobs(("wait.test.ts",)))
        suite = result.read_result(outcomes[0])
        self.assertEqual((suite.ran, suite.passed), (1, 1))

    def test_a_case_that_never_settles_is_ended_by_the_deadline(self):
        if not self.node:
            self.skipTest("this host has no node")
        harness = self.write("harness.ts", HARNESS_TS)
        self.write("hang.test.ts", HANGING_TS)
        jobs = typescript.TypeScriptSuite(
            self.scratch, harness, 1.5,
            executable=self.node).jobs(("hang.test.ts",))
        _, outcomes = self.run_pool(jobs)
        self.assertTrue(outcomes[0].failed)
        self.assertIn("deadline", outcomes[0].error)
        with self.assertRaises(ValueError):
            result.read_result(outcomes[0])

    def test_a_probe_ends_on_its_own_answer(self):
        if not self.node:
            self.skipTest("this host has no node")
        harness = self.write("probe-harness.ts", PROBE_HARNESS_TS)
        _, outcomes = self.run_pool((self.suite(harness).preflight_job(),))
        self.assertEqual("", outcomes[0].error)
        self.assertEqual(0, outcomes[0].returncode)
        self.assertEqual("", typescript.read_preflight(outcomes[0]))

    def test_a_preflight_report_is_one_blocked_case(self):
        if not self.node:
            self.skipTest("this host has no node")
        harness = self.write("harness.ts", PREFLIGHT_HARNESS_TS)
        self.write("ready.test.ts", PREFLIGHT_SPEC_TS)
        _, outcomes = self.run_pool(
            self.suite(harness).jobs(("ready.test.ts",)))
        self.assertEqual(outcomes[0].returncode, 0)
        suite = result.read_result(outcomes[0])
        self.assertEqual((suite.ran, suite.passed), (1, 0))
        self.assertEqual(len(suite.skipped), 1)
        entry = suite.skipped[0]
        self.assertEqual(entry.kind, result.BLOCKED)
        self.assertTrue(entry.executed)
        self.assertTrue(entry.reason.startswith("blocked"))

    def test_a_worker_refuses_without_a_result_path(self):
        if not self.node:
            self.skipTest("this host has no node")
        harness = self.write("harness.ts", HARNESS_TS)
        spec = self.write("spec.test.ts", SPEC_TS)
        job = result.Job(
            index=0, name="spec.test.ts",
            command=(self.node,) + typescript.FLAGS + (
                os.path.join(HERE, "kit", typescript.WORKER), harness, spec),
            cwd=self.scratch, timeout_seconds=120.0)
        _, outcomes = self.run_pool([job])
        self.assertEqual(outcomes[0].returncode, 2)
        with open(outcomes[0].log_path, encoding="utf-8") as handle:
            self.assertIn(result.RESULT_VARIABLE + " is unset", handle.read())


class UnittestWorkerTest(PoolFixture):
    """unittest modules as jobs: unittest's rules, their counts written out."""

    def write(self, name, text):
        path = os.path.join(self.scratch, name)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(text)
        return path

    def job(self, name):
        return result.Job(
            index=0, name=name,
            command=(sys.executable,
                     os.path.join(HERE, "kit", "run-unittest.py"),
                     self.scratch, name),
            cwd=self.scratch, timeout_seconds=120.0, kind=result.UNITTEST)

    def test_a_module_reports_unittest_counts(self):
        self.write("helper.py", UNITTEST_HELPER)
        self.write("test_fixture.py", UNITTEST_MODULE)
        _, outcomes = self.run_pool([self.job("test_fixture.py")])
        outcome = outcomes[0]
        self.assertEqual(outcome.returncode, 1)
        suite = result.read_result(outcome)
        self.assertEqual((suite.ran, suite.passed), (3, 1))
        self.assertEqual(len(suite.failed), 1)
        self.assertIn("test_fails", suite.failed[0])
        # A skipped case ran: it counts toward the total, and passes nothing.
        self.assertEqual([entry.executed for entry in suite.skipped], [True])

    def test_expected_failures_pass_and_unexpected_successes_fail(self):
        self.write("test_expectations.py", UNITTEST_EXPECTATIONS)
        _, outcomes = self.run_pool([self.job("test_expectations.py")])
        suite = result.read_result(outcomes[0])
        self.assertEqual((suite.ran, suite.passed), (2, 1))
        self.assertEqual(len(suite.failed), 1)
        self.assertIn("test_unexpected", suite.failed[0])
        self.assertEqual(suite.skipped, ())

    def log_text(self, outcome):
        with open(outcome.log_path, encoding="utf-8") as handle:
            return handle.read()

    def test_a_module_that_cannot_import_exits_unrunnable(self):
        self.write("test_broken.py", UNITTEST_BROKEN)
        _, outcomes = self.run_pool([self.job("test_broken.py")])
        self.assertEqual(outcomes[0].returncode, result.UNRUNNABLE)
        self.assertIn("no_such_sibling_at_all", self.log_text(outcomes[0]))
        with self.assertRaisesRegex(ValueError, "no result document"):
            result.read_result(outcomes[0])

    def test_two_failed_subtests_fail_one_started_case(self):
        self.write("test_subtests.py", UNITTEST_SUBTESTS)
        _, outcomes = self.run_pool([self.job("test_subtests.py")])
        suite = result.read_result(outcomes[0])
        self.assertEqual((suite.ran, suite.passed), (2, 1))
        self.assertEqual(len(suite.failed), 1)
        self.assertIn("test_examples", suite.failed[0])
        # Both subtest diagnostics stay in the native log.
        log = self.log_text(outcomes[0])
        self.assertIn("deliberate 1", log)
        self.assertIn("deliberate 2", log)

    def test_a_class_fixture_error_is_an_infrastructure_failure(self):
        self.write("test_setupclass.py", UNITTEST_SETUP_CLASS)
        _, outcomes = self.run_pool([self.job("test_setupclass.py")])
        self.assertEqual(outcomes[0].returncode, result.UNRUNNABLE)
        self.assertIn("class fixture broke", self.log_text(outcomes[0]))
        with self.assertRaisesRegex(ValueError, "no result document"):
            result.read_result(outcomes[0])

    def test_a_module_fixture_error_is_an_infrastructure_failure(self):
        self.write("test_setupmodule.py", UNITTEST_SETUP_MODULE)
        _, outcomes = self.run_pool([self.job("test_setupmodule.py")])
        self.assertEqual(outcomes[0].returncode, result.UNRUNNABLE)
        self.assertIn("module fixture broke", self.log_text(outcomes[0]))

    def test_a_teardown_error_is_not_a_second_executed_case(self):
        self.write("test_teardown.py", UNITTEST_TEARDOWN)
        _, outcomes = self.run_pool([self.job("test_teardown.py")])
        suite = result.read_result(outcomes[0])
        self.assertEqual((suite.ran, suite.passed), (1, 0))
        self.assertEqual(len(suite.failed), 1)

    def test_a_skipped_class_keeps_unittest_skip_semantics(self):
        self.write("test_classskip.py", UNITTEST_CLASS_SKIP)
        _, outcomes = self.run_pool([self.job("test_classskip.py")])
        suite = result.read_result(outcomes[0])
        self.assertEqual((suite.ran, suite.passed), (2, 0))
        self.assertEqual(suite.failed, ())
        self.assertEqual([entry.executed for entry in suite.skipped],
                         [True, True])

    def test_a_class_fixture_skip_is_unexecuted(self):
        self.write("test_setupclassskip.py", UNITTEST_SETUP_CLASS_SKIP)
        _, outcomes = self.run_pool([self.job("test_setupclassskip.py")])
        self.assertEqual(outcomes[0].returncode, 0)
        suite = result.read_result(outcomes[0])
        self.assertEqual((suite.ran, suite.passed), (0, 0))
        self.assertEqual([entry.executed for entry in suite.skipped], [False])

    def test_a_module_fixture_skip_is_unexecuted(self):
        self.write("test_setupmoduleskip.py", UNITTEST_SETUP_MODULE_SKIP)
        _, outcomes = self.run_pool([self.job("test_setupmoduleskip.py")])
        self.assertEqual(outcomes[0].returncode, 0)
        suite = result.read_result(outcomes[0])
        self.assertEqual((suite.ran, suite.passed), (0, 0))
        self.assertEqual([entry.executed for entry in suite.skipped], [False])

    def test_two_skipped_subtests_count_once(self):
        self.write("test_skippedsubtests.py", UNITTEST_SKIPPED_SUBTESTS)
        _, outcomes = self.run_pool([self.job("test_skippedsubtests.py")])
        self.assertEqual(outcomes[0].returncode, 0)
        suite = result.read_result(outcomes[0])
        self.assertEqual((suite.ran, suite.passed), (1, 0))
        self.assertEqual(len(suite.skipped), 1)
        self.assertTrue(suite.skipped[0].executed)

    def test_a_failed_subtest_takes_precedence_over_a_skip(self):
        self.write("test_skipandfailure.py", UNITTEST_SKIP_AND_FAILURE)
        _, outcomes = self.run_pool([self.job("test_skipandfailure.py")])
        self.assertEqual(outcomes[0].returncode, 1)
        suite = result.read_result(outcomes[0])
        self.assertEqual((suite.ran, suite.passed), (1, 0))
        self.assertEqual(len(suite.failed), 1)
        self.assertEqual(suite.skipped, ())

    def test_a_module_that_skips_itself_reports_an_unexecuted_skip(self):
        self.write("test_moduleskip.py", UNITTEST_MODULE_SKIP)
        _, outcomes = self.run_pool([self.job("test_moduleskip.py")])
        self.assertEqual(outcomes[0].returncode, 0)
        suite = result.read_result(outcomes[0])
        self.assertEqual((suite.ran, suite.passed), (0, 0))
        self.assertEqual([entry.executed for entry in suite.skipped], [False])


class BootstrapTest(PoolFixture):
    """A copy that is not the published one stops before any case runs."""

    def test_a_damaged_copy_stops_before_the_suite_starts(self):
        payload = os.path.join(self.scratch, "kit")
        os.makedirs(payload)
        for name in sorted(os.listdir(os.path.join(HERE, "kit"))):
            source = os.path.join(HERE, "kit", name)
            if os.path.isfile(source) and not os.path.islink(source):
                shutil.copy(source, os.path.join(payload, name))
        publish_kit.publish(payload)
        with open(os.path.join(payload, "pool.py"), "a",
                  encoding="utf-8") as handle:
            handle.write("# drift\n")
        _, outcomes = self.run_pool(
            [self.job(0, "bootstrap", BOOTSTRAP, payload)])
        self.assertNotEqual(outcomes[0].returncode, 0)
        text = ""
        with open(outcomes[0].log_path, encoding="utf-8") as handle:
            text = handle.read()
        self.assertNotIn("started", text)
        self.assertIn("KitDamaged", text)


class ManifestTest(unittest.TestCase):
    """The declared list must match the tree it describes."""

    def setUp(self):
        self.directory = tempfile.mkdtemp(
            prefix="pikit-manifest-", dir=isolation.host_scratch())
        for name in ("one.test.ts", "two.test.ts"):
            with open(os.path.join(self.directory, name), "w") as handle:
                handle.write("// a file\n")
        self.path = os.path.join(self.directory, "manifest.txt")

    def tearDown(self):
        shutil.rmtree(self.directory, ignore_errors=True)

    def write(self, text):
        with open(self.path, "w", encoding="utf-8") as handle:
            handle.write(text)

    def test_load_keeps_order_and_skips_comments(self):
        self.write("# the suite\none.test.ts  # first\ntwo.test.ts\n")
        self.assertEqual(
            manifest.load(self.path, self.directory, ".test.ts"),
            ("one.test.ts", "two.test.ts"))

    def test_manifest_rejects_drift(self):
        for text in ("one.test.ts\none.test.ts\n", "absent.test.ts\n",
                     "../outside.test.ts\n", "sub/one.test.ts\n",
                     "harness.ts\n", "/abs.test.ts\n"):
            self.write(text)
            with self.assertRaises(manifest.ManifestError):
                manifest.load(self.path, self.directory, ".test.ts")

    def test_manifest_load_rejects_an_omitted_file(self):
        self.write("one.test.ts\n")
        with self.assertRaises(manifest.ManifestError) as raised:
            manifest.load(self.path, self.directory, ".test.ts")
        self.assertIn("two.test.ts", str(raised.exception))

    def test_a_declared_link_is_refused(self):
        # House rule: a test never makes an alias on the host. The decision
        # to refuse one belongs to os.path.islink, so the test stands in
        # for it rather than creating a link.
        self.write("one.test.ts\ntwo.test.ts\n")
        with mock.patch("kit.manifest.os.path.islink", return_value=True):
            with self.assertRaises(manifest.ManifestError):
                manifest.load(self.path, self.directory, ".test.ts")


class VerifyTest(unittest.TestCase):
    """A kit copy proves it is the published one, or refuses to run."""

    def setUp(self):
        self.root = tempfile.mkdtemp(
            prefix="pikit-verify-", dir=isolation.host_scratch())
        self.payload = os.path.join(self.root, "kit")
        os.makedirs(self.payload)
        for name in ("capacity.py", "pool.py"):
            shutil.copy(os.path.join(HERE, "kit", name),
                        os.path.join(self.payload, name))
        self.pin = os.path.join(self.root, verify.PIN)
        publish_kit.publish(self.payload)

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def test_the_payload_this_repository_ships_verifies(self):
        manifest = verify.verify(os.path.join(HERE, "kit"))
        for name in ("typescript.py", typescript.WORKER, "run-unittest.py",
                     "pool.py", "process.py"):
            self.assertIn(name, manifest["files"])

    def test_a_published_copy_verifies(self):
        published = verify.verify(self.payload)
        self.assertEqual(sorted(published["files"]), ["capacity.py", "pool.py"])
        self.assertTrue(os.path.isfile(self.pin))

    def test_kit_rejects_modified_payload(self):
        with open(os.path.join(self.payload, "pool.py"), "a") as handle:
            handle.write("# drift\n")
        with self.assertRaises(verify.KitDamaged):
            verify.verify(self.payload)

    def test_kit_rejects_rewritten_manifest(self):
        path = os.path.join(self.payload, verify.MANIFEST)
        with open(path, encoding="utf-8") as handle:
            document = handle.read()
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(document.replace("capacity.py", "pool.py", 1))
        with self.assertRaises(verify.KitDamaged):
            verify.verify(self.payload)

    def test_publication_never_reuses_a_predictable_staging_name(self):
        target = os.path.join(self.root, "pin")
        sentinel = target + ".writing"
        with open(sentinel, "w", encoding="utf-8") as handle:
            handle.write("kept")
        publish_kit._write(target, b"payload")
        with open(target, "rb") as handle:
            self.assertEqual(handle.read(), b"payload")
        with open(sentinel, encoding="utf-8") as handle:
            self.assertEqual(handle.read(), "kept")
        self.assertEqual(
            [entry for entry in os.listdir(self.root)
             if entry.startswith(".pin-")], [])

    def test_verify_rejects_missing_metadata(self):
        for path in (self.pin, os.path.join(self.payload, verify.MANIFEST)):
            os.rename(path, path + ".aside")
            with self.assertRaises(verify.KitDamaged):
                verify.verify(self.payload)
            os.rename(path + ".aside", path)

    def test_verify_rejects_linked_metadata_and_extra_links(self):
        extra = os.path.join(self.payload, "extra.py")
        with open(extra, "w") as handle:
            handle.write("# no owner\n")
        with mock.patch("kit.verify.os.path.islink",
                        side_effect=lambda path: path == extra):
            with self.assertRaises(verify.KitDamaged):
                verify.verify(self.payload)
        os.remove(extra)
        manifest_path = os.path.join(self.payload, verify.MANIFEST)
        with mock.patch("kit.verify.os.path.islink",
                        side_effect=lambda path: path == manifest_path):
            with self.assertRaises(verify.KitDamaged):
                verify.verify(self.payload)

    def test_verify_rejects_nested_payload_entries(self):
        os.makedirs(os.path.join(self.payload, "nested"))
        with self.assertRaises(verify.KitDamaged):
            verify.verify(self.payload)

    def test_verify_rejects_duplicate_keys_with_a_matching_pin(self):
        import hashlib

        raw = (
            b'{"version": 1, "files": {"capacity.py": "'
            + b"0" * 64 + b'"}, "files": {"capacity.py": "'
            + b"0" * 64 + b'"}}')
        with open(os.path.join(self.payload, verify.MANIFEST), "wb") as handle:
            handle.write(raw)
        with open(self.pin, "wb") as handle:
            handle.write(hashlib.sha256(raw).hexdigest().encode("ascii"))
        with self.assertRaises(verify.KitDamaged):
            verify.verify(self.payload)



class FakeWindowsApi:
    """A kernel32 stand-in: it records the launch and fails where told."""

    def __init__(self, fail_at=None, fail_close=(), fail_after_create=False,
                 fail_terminate=False, wait_times_out=False,
                 persistent_close=False):
        self.fail_at = fail_at
        self.fail_after_create = fail_after_create
        self.calls = []
        self.closed = []
        self.fail_close = set(fail_close)
        self.fail_terminate = fail_terminate
        self.wait_times_out = wait_times_out
        self.persistent_close = persistent_close

    def _step(self, name):
        self.calls.append(name)
        if self.fail_at == name:
            raise process_containment.ContainmentFailure("failed at %s" % (name,))

    def create_job(self):
        self._step("create_job")
        return 101

    def limit_job(self, job):
        self._step("limit_job")

    def create_suspended(self, command, cwd, environment_map, log,
                         information):
        if self.fail_after_create:
            # Creation succeeded and its temporary-handle release did not.
            information.hProcess = 201
            information.hThread = 202
            information.dwProcessId = 42
            self.calls.append("create_suspended")
            raise process_containment.ContainmentFailure(
                "temporary handle: cannot close 401")
        self._step("create_suspended")
        information.hProcess = 201
        information.hThread = 202
        information.dwProcessId = 42

    def assign(self, job, information):
        self._step("assign")

    def resume(self, information):
        self._step("resume")

    def terminate(self, information):
        self.calls.append("terminate")
        if self.fail_terminate:
            raise process_containment.ContainmentFailure(
                "cannot terminate the process")

    def wait(self, information, seconds):
        self.calls.append("wait")
        return not self.wait_times_out

    def exit_code(self, information):
        return 1

    def close(self, handle):
        self.calls.append("close")
        self.closed.append(handle)
        if handle in self.fail_close:
            if not self.persistent_close:
                self.fail_close.discard(handle)
            raise process_containment.ContainmentFailure(
                "cannot close %s" % (handle,))


class ScriptedWindowsApi(FakeWindowsApi):
    """A fake whose termination and waits follow a script."""

    def __init__(self, terminations, waits):
        super().__init__(fail_at="assign")
        self.terminations = list(terminations)
        self.waits = list(waits)
        self.terminate_attempts = 0
        self.wait_attempts = 0

    def terminate(self, information):
        self.terminate_attempts += 1
        self.calls.append("terminate")
        if not self.terminations.pop(0):
            raise process_containment.ContainmentFailure("cannot terminate")

    def wait(self, information, seconds):
        self.wait_attempts += 1
        self.calls.append("wait")
        return self.waits.pop(0)


class WindowsLaunchTest(unittest.TestCase):
    """Windows is contained at creation, or nothing is left running."""

    def setUp(self):
        self.log = mock.Mock()
        self.log.name = "output.log"

    def test_launch_contains_before_it_resumes(self):
        api = FakeWindowsApi()
        process_handle, job = windows.launch(
            api, ("job",), "/cwd", {"A": "b"}, self.log, 1.0, 0.01)
        self.assertLess(api.calls.index("create_job"), api.calls.index("assign"))
        self.assertLess(api.calls.index("assign"), api.calls.index("resume"))
        self.assertEqual(job, 101)
        self.assertEqual(process_handle.pid, 42)

    def test_every_failed_step_rolls_back(self):
        for step in ("create_job", "limit_job", "create_suspended",
                     "assign", "resume"):
            api = FakeWindowsApi(fail_at=step)
            with self.assertRaises(process_containment.ContainmentFailure):
                windows.launch(api, ("job",), "/cwd", {}, self.log, 1.0, 0.01)
            if step == "create_job":
                # Nothing was created, so there is nothing to end or release.
                self.assertNotIn("terminate", api.calls)
                self.assertNotIn("close", api.calls)
                continue
            if step == "limit_job":
                self.assertNotIn("terminate", api.calls)
                self.assertEqual(api.closed, [101])
                continue
            if step == "create_suspended":
                self.assertNotIn("terminate", api.calls)
                self.assertEqual(api.closed, [101])
                continue
            self.assertIn("terminate", api.calls, step)
            self.assertIn("wait", api.calls, step)
            self.assertEqual(sorted(api.closed), [101, 201, 202], step)

    def test_post_creation_stdio_close_failure_rolls_back_suspended_child(self):
        api = FakeWindowsApi(fail_after_create=True)
        with self.assertRaises(process_containment.ContainmentFailure):
            windows.launch(api, ("job",), "/cwd", {}, self.log, 1.0, 0.01)
        # The record was owned before creation, so nothing is orphaned.
        self.assertIn("terminate", api.calls)
        self.assertIn("wait", api.calls)
        self.assertEqual(sorted(api.closed), [101, 201, 202])

    def test_failed_thread_close_keeps_handle_for_rollback(self):
        api = FakeWindowsApi(fail_close=(202,))
        with self.assertRaises(process_containment.ContainmentFailure):
            windows.launch(api, ("job",), "/cwd", {}, self.log, 1.0, 0.01)
        self.assertEqual(api.closed.count(202), 2)
        self.assertEqual(sorted(set(api.closed)), [101, 201, 202])

    def test_failed_process_close_retains_handle(self):
        api = FakeWindowsApi(fail_close=(201,))
        information = windows.ProcessInformation()
        information.hProcess = 201
        process_handle = windows.WindowsProcess(api, information)
        with self.assertRaises(process_containment.ContainmentFailure):
            process_handle.close()
        self.assertEqual(information.hProcess, 201)
        api.fail_close.clear()
        process_handle.close()
        self.assertIsNone(information.hProcess)

    def test_unconfirmed_rollback_retains_process_and_scratch(self):
        api = FakeWindowsApi(fail_at="assign", fail_terminate=True,
                             wait_times_out=True)
        with self.assertRaises(process_containment.IncompleteRollback) as raised:
            windows.launch(api, ("job",), "/cwd", {}, self.log, 1.0, 0.01)
        failure = raised.exception
        # Nothing closed what it could not end: the owner keeps them.
        self.assertEqual(failure.containment.job, 101)
        self.assertEqual(failure.containment.child.information.hProcess, 201)
        self.assertEqual(failure.containment.child.information.hThread, 202)
        self.assertNotIn("close", api.calls)
        self.assertIn("cannot terminate", str(failure))
        self.assertIn("did not end", str(failure))

    def test_a_failed_step_names_itself(self):
        api = FakeWindowsApi(fail_at="assign")
        with self.assertRaises(process_containment.ContainmentFailure) as raised:
            windows.launch(api, ("job",), "/cwd", {}, self.log, 1.0, 0.01)
        self.assertIn("failed at assign", str(raised.exception))



class FakeKernel32:
    """A kernel32 stand-in that answers with records instead of a process."""

    def __init__(self):
        self.calls = []
        self.wait_status = windows.WAIT_OBJECT_0
        self.duplicates = 0
        for name in (
                "CreateJobObjectW", "SetInformationJobObject",
                "AssignProcessToJobObject", "CreateProcessW", "ResumeThread",
                "TerminateProcess", "WaitForSingleObject", "GetExitCodeProcess",
                "CloseHandle", "CreateFileW", "DuplicateHandle",
                "GetCurrentProcess", "InitializeProcThreadAttributeList",
                "UpdateProcThreadAttribute", "DeleteProcThreadAttributeList"):
            setattr(self, name, self._answer(name))

    def _answer(self, name):
        def call(*arguments):
            self.calls.append((name, arguments))
            if name == "CreateJobObjectW":
                return 101
            if name == "CreateFileW":
                return 301
            if name == "GetCurrentProcess":
                return 999
            if name == "DuplicateHandle":
                self.duplicates += 1
                arguments[3]._obj.value = 400 + self.duplicates
                return 1
            if name == "InitializeProcThreadAttributeList":
                if arguments[0] is None:
                    arguments[3]._obj.value = 128
                    return 0
                return 1
            if name == "CreateProcessW":
                information = arguments[9]._obj
                information.hProcess = 201
                information.hThread = 202
                information.dwProcessId = 42
                return 1
            if name == "WaitForSingleObject":
                return self.wait_status
            if name == "GetExitCodeProcess":
                arguments[1]._obj.value = 0
                return 1
            if name == "ResumeThread":
                return 1
            return 1

        return call

    def names(self):
        return [name for name, _ in self.calls]


def _handle(value):
    """A handle as a plain number, however ctypes carried it."""
    return getattr(value, "value", value)


class WindowsNativeTest(unittest.TestCase):
    """The native launch keeps every handle it takes, and gives each back."""

    def setUp(self):
        self.kernel = FakeKernel32()
        self.api = windows.WindowsApi(kernel32=self.kernel)
        self.api.standard_output = lambda log: 555
        self.log = mock.Mock()
        self.log.fileno.return_value = 7

    def test_create_suspended_owns_every_handle(self):
        information = windows.ProcessInformation()
        self.api.create_suspended(
            ("job", "an argument with spaces"), "/cwd", {"A": "b"}, self.log,
            information)
        names = self.kernel.names()
        self.assertEqual(names.count("DuplicateHandle"), 2)
        self.assertIn("UpdateProcThreadAttribute", names)
        self.assertIn("DeleteProcThreadAttributeList", names)
        closed = {_handle(arguments[0]) for name, arguments in self.kernel.calls
                  if name == "CloseHandle"}
        # The null device and both private duplicates leave the parent here.
        self.assertEqual(closed, {301, 401, 402})
        self.assertEqual(information.hProcess, 201)
        self.assertEqual(information.hThread, 202)
        self.assertEqual(information.dwProcessId, 42)

    def test_the_handle_list_names_exactly_the_child_handles(self):
        self.api.create_suspended(
            ("job",), "/cwd", {}, self.log, windows.ProcessInformation())
        updated = [arguments for name, arguments in self.kernel.calls
                   if name == "UpdateProcThreadAttribute"]
        self.assertEqual(len(updated), 1)
        listed = [_handle(entry) for entry in updated[0][3]]
        self.assertEqual(listed, [401, 402])

    def test_wait_distinguishes_failure_from_timeout(self):
        information = mock.Mock(hProcess=201)
        self.kernel.wait_status = windows.WAIT_TIMEOUT
        self.assertFalse(self.api.wait(information, 0.1))
        self.kernel.wait_status = windows.WAIT_FAILED
        with self.assertRaises(process_containment.ContainmentFailure):
            self.api.wait(information, 0.1)
        self.kernel.wait_status = windows.WAIT_OBJECT_0
        self.assertTrue(self.api.wait(information, 0.1))

    def test_command_line_reaches_create_process(self):
        import subprocess

        for arguments in (("job", ""), ("job", "a b"), ("job", 'a"b'),
                          ("job", "C:\\a dir\\")):
            self.kernel.calls.clear()
            self.api.create_suspended(
                arguments, "/cwd", {}, self.log, windows.ProcessInformation())
            calls = [values for name, values in self.kernel.calls
                     if name == "CreateProcessW"]
            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0][1].value,
                             subprocess.list2cmdline(list(arguments)))

    def test_an_invalid_null_handle_stops_the_launch(self):
        self.kernel.CreateFileW = lambda *arguments: windows.INVALID_HANDLE_VALUE
        with self.assertRaises(process_containment.ContainmentFailure):
            self.api.create_suspended(
                ("job",), "/cwd", {}, self.log, windows.ProcessInformation())
        self.assertNotIn("DuplicateHandle", self.kernel.names())
        self.assertNotIn("CreateProcessW", self.kernel.names())

    def test_a_temporary_handle_failure_still_releases_the_others(self):
        self.kernel.CloseHandle = self._failing_close(401)
        with self.assertRaises(process_containment.ContainmentFailure) as raised:
            self.api.create_suspended(
                ("job",), "/cwd", {}, self.log, windows.ProcessInformation())
        self.assertIn("temporary handle", str(raised.exception))
        closed = [_handle(arguments[0]) for name, arguments in self.kernel.calls
                  if name == "CloseHandle"]
        self.assertEqual(closed, [301, 401, 402])

    def test_wait_rejects_a_finite_deadline_that_means_forever(self):
        information = mock.Mock(hProcess=201)
        self.kernel.calls.clear()
        with self.assertRaises(process_containment.ContainmentFailure):
            self.api.wait(information, windows.INFINITE / 1000.0)
        self.assertNotIn("WaitForSingleObject", self.kernel.names())
        self.kernel.wait_status = windows.WAIT_OBJECT_0
        self.assertTrue(
            self.api.wait(information, (windows.INFINITE - 1) / 1000.0))
        self.kernel.calls.clear()
        with self.assertRaises(process_containment.ContainmentFailure):
            self.api.wait(information, (windows.INFINITE + 1) / 1000.0)
        self.assertNotIn("WaitForSingleObject", self.kernel.names())
        self.kernel.wait_status = windows.WAIT_TIMEOUT
        self.assertFalse(self.api.wait(information, 0))

    def _failing_close(self, handle):
        def close(actual):
            self.kernel.calls.append(("CloseHandle", (actual,)))
            if _handle(actual) == handle:
                return 0
            return 1

        return close


if __name__ == "__main__":
    unittest.main(verbosity=2)
