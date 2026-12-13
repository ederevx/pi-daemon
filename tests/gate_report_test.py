#!/usr/bin/env python3
"""The gate's report: what a suite's own measurement is read as.

The gate decides coverage from what a suite reported - a structured job's
document, or the text a Python suite printed - so a case it misreads is a
case it credits wrongly: a blocked prerequisite counted as a pass is a run
that exited zero without showing the property. These cases feed the reader
the shapes both producers emit, the document through the real worker.
"""

import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import run  # noqa: E402
from kit import configuration, process, result, typescript  # noqa: E402


class ReportTests(unittest.TestCase):
    """One suite's output in, the gate's verdict out."""

    def _step(self, output):
        step = run.Step("example", ["true"], suite=True)
        step._read(output)
        return step

    def test_a_blocked_skip_is_blocked_not_unsupported(self):
        step = self._step(
            "test_example (example.Tests) ... skipped "
            "'blocked: prerequisite unavailable'\n"
            "Ran 1 test in 0.001s\n")
        self.assertEqual(1, step.ran)
        self.assertEqual([], step.unsupported)
        self.assertEqual([("test_example (example.Tests)",
                           "prerequisite unavailable")], step.blocked)
        self.assertEqual([], step.failed)

    def test_an_ordinary_skip_is_unsupported(self):
        step = self._step(
            "test_example (example.Tests) ... skipped 'no /proc on Windows'\n"
            "Ran 1 test in 0.001s\n")
        self.assertEqual([], step.blocked)
        self.assertEqual([("test_example (example.Tests)",
                           "no /proc on Windows")], step.unsupported)

    def test_a_failure_line_names_the_case(self):
        step = self._step(
            "test_example (example.Tests) ... FAIL\n"
            "FAIL: test_example (example.Tests)\n"
            "Ran 1 test in 0.001s\n")
        self.assertEqual(["test_example (example.Tests)"], step.failed)

    def test_a_file_document_reaches_the_step_as_a_suite(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("this host has no node")
        settings = configuration.Configuration.from_environment()
        scratch = tempfile.mkdtemp(prefix="pdt-report-",
                                   dir=run.isolation.host_scratch())
        try:
            case = os.path.join(scratch, "blocked.test.ts")
            with open(case, "w", encoding="utf-8") as handle:
                handle.write(
                    'import { skip, test } from "%s";\n'
                    'test("needs a peer", () => skip("blocked: no peer here"));\n'
                    % Path(os.path.join(REPO, "tests", "ts",
                                        "harness.ts")).as_uri())
            root = os.path.join(scratch, "jobs")
            os.makedirs(root)
            runner = process.Process(root, settings)
            outcome = runner.execute(result.Job(
                index=0, name="blocked.test.ts",
                command=(node,) + typescript.FLAGS + (
                    os.path.join(REPO, "tests", "kit", "run-file.ts"),
                    os.path.join(REPO, "tests", "ts", "harness.ts"), case),
                cwd=REPO, timeout_seconds=settings.timeout,
                kind=result.TYPESCRIPT))
            self.assertEqual("", outcome.error)
            self.assertEqual(0, outcome.returncode)
            step = run.Step("example", ["true"], suite=True)
            step.accept([outcome])
            self.assertEqual(1, step.ran)
            self.assertEqual(0, step.passed)
            self.assertEqual([], step.unsupported)
            self.assertEqual([("needs a peer", "no peer here")], step.blocked)
            self.assertEqual([], step.failed)
        finally:
            shutil.rmtree(scratch, ignore_errors=True)
    def test_a_suite_level_refusal_is_one_named_case(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("this host has no node")
        settings = configuration.Configuration.from_environment()
        scratch = tempfile.mkdtemp(prefix="pdt-suite-",
                                   dir=run.isolation.host_scratch())
        try:
            # A copy of the harness where its peers cannot resolve: the one
            # decision must name the suite once and submit no file at all.
            suite = os.path.join(scratch, "suite")
            directory = os.path.join(suite, "tests", "ts")
            os.makedirs(directory)
            shutil.copy(os.path.join(REPO, "tests", "ts", "harness.ts"),
                        os.path.join(directory, "harness.ts"))
            with open(os.path.join(suite, "package.json"), "w",
                      encoding="utf-8") as handle:
                handle.write('{"peerDependencies": {"no-such-peer-xyz": "1"}}\n')
            with open(os.path.join(directory, "manifest.txt"), "w") as handle:
                handle.write("never-reached.test.ts\n")
            # Present and runnable, so a file job would show up as a second
            # case: the decision is that it is never submitted.
            with open(os.path.join(directory, "never-reached.test.ts"), "w",
                      encoding="utf-8") as handle:
                handle.write('import { test } from "./harness.ts";\n'
                             'test("ran", () => {});\n')
            step = run.TypeScriptStep("extension suite", suite, directory)
            root = os.path.join(scratch, "jobs")
            os.makedirs(root)
            pool = run.scheduler.TestPool(
                process=process.Process(root, settings), settings=settings)
            self.assertEqual((), step.prepare(pool, settings))
            step.accept(step.asked)
            self.assertEqual(1, step.ran)
            self.assertEqual(0, step.passed)
            self.assertEqual([], step.failed)
            self.assertEqual(
                [("extension suite",
                  "no-such-peer-xyz unresolved; link package.json's "
                  "peerDependencies from the pi install into node_modules/")],
                step.blocked)
        finally:
            shutil.rmtree(scratch, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
