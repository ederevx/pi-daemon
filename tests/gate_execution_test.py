#!/usr/bin/env python3
"""The gate's execution: one queue, and counts that come from documents.

A step's report is only as good as the two facts behind it: which jobs ran
at once, and what their producers said about them. These cases drive the
coordinator with real processes that must meet each other, and feed the
step documents whose counts a subtraction from the exit code would lose.
"""

import contextlib
import io
import json
import os
import shutil
import sys
import tempfile
import time
import unittest
from pathlib import Path

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import run  # noqa: E402
from kit import configuration, manifest, process, result  # noqa: E402
from kit import pool as scheduler  # noqa: E402

# Two jobs that report when they ran: each leaves its own start and end, and
# waits a moment for the other's start, so the case reads the intervals the
# host actually ran instead of trusting what the queue says it did.
RENDEZVOUS = """
import os, sys, time
here, mine, other = sys.argv[1:4]
start = time.time()
open(os.path.join(here, mine + ".start"), "w").write(repr(start))
deadline = start + 2
met = False
while time.time() < deadline:
    if os.path.exists(os.path.join(here, other + ".start")):
        met = True
        break
    time.sleep(0.01)
open(os.path.join(here, mine + ".end"), "w").write(repr(time.time()))
print("met" if met else "alone")
"""


# One job that leaves its mark, then waits for the other side's.
MEET = """
import os, sys, time
mine, other = sys.argv[1:3]
open(mine, "w").close()
deadline = time.time() + 20
while time.time() < deadline:
    if os.path.exists(other):
        raise SystemExit(0)
    time.sleep(0.01)
raise SystemExit(1)
"""


class Scratch:
    """A directory this case owns, under the host's scratch root."""

    def __init__(self):
        self.root = tempfile.mkdtemp(prefix="pdt-exec-",
                                     dir=run.isolation.host_scratch())

    def path(self, name):
        return os.path.join(self.root, name)

    def cleanup(self):
        shutil.rmtree(self.root, ignore_errors=True)


class GateExecutionTests(unittest.TestCase):
    """The coordinator and the step reader, with real and synthetic jobs."""

    def setUp(self):
        self.scratch = Scratch()
        self.settings = configuration.Configuration.from_environment()
        self.pool = self._pool("jobs")

    def _pool(self, name, jobs=None):
        """A pool whose job trees have a root of their own."""
        root = self.scratch.path(name)
        os.makedirs(root, exist_ok=True)
        settings = self.settings
        if jobs is not None:
            settings = configuration.Configuration(jobs=jobs)
        return scheduler.TestPool(
            process=process.Process(root, settings), settings=settings)

    def tearDown(self):
        self.scratch.cleanup()

    def _step(self, name, mine, other):
        return run.Step(name, [sys.executable, "-c", RENDEZVOUS,
                               self.scratch.root, mine, other])

    def _interval(self, name):
        """The wall-clock span one rendezvous job reported."""
        with open(self.scratch.path(name + ".start")) as handle:
            start = float(handle.read())
        with open(self.scratch.path(name + ".end")) as handle:
            return start, float(handle.read())

    def _overlaps(self):
        (a_start, a_end), (b_start, b_end) = (self._interval("a"),
                                              self._interval("b"))
        return a_start < b_end and b_start < a_end

    def _run_rendezvous(self, pool):
        first = self._step("first", "a", "b")
        second = self._step("second", "b", "a")
        execution = run.GateExecution([first, second], pool, self.settings)
        execution.execute()
        for step in (first, second):
            step.accept(execution.outcomes[step])
            self.assertEqual([], step.failed, step.name)

    def test_two_steps_meet_inside_one_queue(self):
        # Two workers whatever this host's ambient cap says: the property is
        # that one queue can overlap two steps, not that it was allowed to.
        self._run_rendezvous(self._pool("parallel", jobs=2))
        self.assertTrue(self._overlaps(), "one queue ran the two steps at once")

    def test_one_worker_serializes_the_same_queue(self):
        self._run_rendezvous(self._pool("serial", jobs=1))
        self.assertFalse(self._overlaps(), "one worker ran them one at a time")

    def test_a_node_job_and_a_python_job_share_the_queue(self):
        suite = self.scratch.path("suite")
        directory = os.path.join(suite, "tests", "ts")
        os.makedirs(directory)
        shutil.copy(os.path.join(REPO, "tests", "ts", "harness.ts"),
                    os.path.join(directory, "harness.ts"))
        with open(os.path.join(suite, "package.json"), "w",
                  encoding="utf-8") as handle:
            handle.write('{"peerDependencies": {}}\n')
        with open(os.path.join(directory, "manifest.txt"), "w") as handle:
            handle.write("rendezvous.test.ts\n")
        node_mark = self.scratch.path("node.mark")
        py_mark = self.scratch.path("python.mark")
        with open(os.path.join(directory, "rendezvous.test.ts"), "w") as handle:
            handle.write(
                'import { test } from "%s";\n'
                'import { existsSync, writeFileSync } from "node:fs";\n'
                'test("rendezvous", async () => {\n'
                '  writeFileSync(%s, "");\n'
                '  const deadline = Date.now() + 20000;\n'
                '  while (Date.now() < deadline) {\n'
                '    if (existsSync(%s)) return;\n'
                '    await new Promise((done) => setTimeout(done, 10));\n'
                '  }\n'
                '  throw new Error("the python job never arrived");\n'
                '});\n'
                % (Path(os.path.join(directory, "harness.ts")).as_uri(),
                   json.dumps(node_mark), json.dumps(py_mark)))
        # The python side of the pair: it leaves its mark where the Node
        # case looks for it, then waits for the Node case's own.
        python = run.Step("python job", [sys.executable, "-c", MEET, py_mark,
                                         node_mark])
        node = run.TypeScriptStep("node job", suite, directory)
        pool = self._pool("mixed", jobs=2)
        execution = run.GateExecution([python, node], pool, self.settings)
        execution.execute()
        for step in (python, node):
            step.accept(execution.outcomes[step])
            self.assertEqual(0, step.returncode, step.name)
            self.assertEqual([], step.failed, step.name)
        self.assertEqual(1, node.passed, "the node case passed")

    def _document(self, name, document, error="", returncode=0):
        path = os.path.join(self.scratch.root, name)
        with open(path, "w", encoding="utf-8") as handle:
            json.dump(document, handle)
        return result.Outcome(
            job=result.Job(index=0, name=name + ".suite", command=("true",),
                           cwd=REPO, timeout_seconds=30,
                           kind=result.TYPESCRIPT),
            returncode=returncode, log_path="",
            scratch_path=self.scratch.root, result_path=path, error=error)

    def _suite(self, document, name="file"):
        step = run.Step("suite", ["true"], suite=True)
        step.accept([self._document(name, document)])
        return step

    def test_a_supervisor_error_fails_a_step_whose_child_exited_zero(self):
        step = run.Step("suite", ["true"], suite=True)
        step.accept([self._document(
            "supervised", {"ran": 1, "passed": 1, "failed": [], "skipped": []},
            error="containment close: RuntimeError: could not close")])
        self.assertEqual(1, step.ran)
        self.assertEqual(1, step.passed, "the document still measured a pass")
        self.assertEqual(1, step.returncode, "a reported error is not a pass")
        self.assertTrue(any("containment close" in name
                            for name in step.failed), step.failed)

    def test_measured_passes_survive_a_registration_only_skip(self):
        step = self._suite(
            {"ran": 1, "passed": 1, "failed": [], "skipped": [
                {"name": "case", "reason": "no /proc here",
                 "kind": "unsupported", "executed": False}]})
        self.assertEqual(1, step.ran)
        self.assertEqual(1, step.passed, "the pass is not a subtraction")
        self.assertEqual([("case", "no /proc here")], step.unsupported)

    def test_a_passing_file_survives_a_crashed_one(self):
        step = run.Step("suite", ["true"], suite=True)
        crashed = self._document("crashed", {"ran": 0, "passed": 0,
                                             "failed": [], "skipped": []},
                                 error="ended by SIGKILL", returncode=-9)
        os.unlink(crashed.result_path)
        step.accept([self._document(
            "passing", {"ran": 1, "passed": 1, "failed": [], "skipped": []}),
            crashed])
        self.assertEqual(1, step.ran)
        self.assertEqual(1, step.passed)
        self.assertEqual(["crashed.suite"], step.failed)

    def test_a_failed_probe_submits_no_file(self):
        suite = self.scratch.path("refused")
        directory = os.path.join(suite, "tests", "ts")
        os.makedirs(directory)
        shutil.copy(os.path.join(REPO, "tests", "ts", "harness.ts"),
                    os.path.join(directory, "harness.ts"))
        with open(os.path.join(suite, "package.json"), "w",
                  encoding="utf-8") as handle:
            handle.write('{"peerDependencies": {}}\n')
        with open(os.path.join(directory, "manifest.txt"), "w") as handle:
            handle.write("never-reached.test.ts\n")
        with open(os.path.join(directory, "never-reached.test.ts"), "w",
                  encoding="utf-8") as handle:
            handle.write('import { test } from "./harness.ts";\n'
                         'test("ran", () => { throw new Error("ran"); });\n')
        job = result.Job(index=0, name="suite preflight", command=("true",),
                         cwd=REPO, timeout_seconds=30,
                         kind=result.PREFLIGHT)
        answer = os.path.join(self.scratch.root, "answer.json")
        with open(answer, "w", encoding="utf-8") as handle:
            json.dump({"reason": ""}, handle)
        outcome = result.Outcome(
            job=job, returncode=0, log_path="",
            scratch_path=self.scratch.root, result_path=answer,
            error="ended by SIGTERM")

        class FailedProbe:
            """A pool whose one answer is a probe that did not survive."""

            def run(self, jobs):
                return (outcome,)

        step = run.TypeScriptStep("refused", suite, directory)
        self.assertEqual((), step.prepare(FailedProbe(), self.settings))
        step.accept((outcome,))
        self.assertTrue(step.failed, "a failed probe fails the step")
        self.assertEqual([], step.blocked)

    def test_an_omitted_file_fails_the_step(self):
        suite = self.scratch.path("omitted")
        directory = os.path.join(suite, "tests", "ts")
        os.makedirs(directory)
        shutil.copy(os.path.join(REPO, "tests", "ts", "harness.ts"),
                    os.path.join(directory, "harness.ts"))
        for name in ("declared.test.ts", "forgotten.test.ts"):
            with open(os.path.join(directory, name), "w") as handle:
                handle.write('import { test } from "./harness.ts";\n')
        with open(os.path.join(directory, "manifest.txt"), "w") as handle:
            handle.write("declared.test.ts\n")
        with self.assertRaises(manifest.ManifestError):
            manifest.load(os.path.join(directory, "manifest.txt"), directory,
                          ".test.ts")
        step = run.TypeScriptStep("omitted", suite, directory)
        execution = run.GateExecution([step], self.pool, self.settings)
        execution.execute()
        self.assertIsNotNone(step.plan_error)
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertFalse(step.report(self.pool, ()))
        self.assertTrue(step.failed)


if __name__ == "__main__":
    unittest.main()
