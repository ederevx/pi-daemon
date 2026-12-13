#!/usr/bin/env python3
"""The gate's report: what a suite's own output is read as.

The gate decides coverage from the text a suite printed, so a case it
misreads is a case it credits wrongly: a blocked prerequisite counted as a
pass is a run that exited zero without showing the property. These cases
feed the parser the shapes a suite and the TypeScript harness print.
"""

import os
import shutil
import subprocess
import sys
import unittest

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import run  # noqa: E402
from kit import configuration, typescript  # noqa: E402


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

    def test_the_harness_summary_keeps_its_blocked_classification(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("this host has no node")
        # The harness itself, not a test file: its peers are the thing a
        # missing prerequisite would block, and this case must hold either
        # way. Its own output is the producer, the gate's reader consumes it.
        script = (
            'import { registry, skip, test } from "./tests/ts/harness.ts";\n'
            'test("needs a peer", () => skip("blocked: no peer here"));\n'
            'await registry.runAll();\n')
        settings = configuration.Configuration.from_environment()
        completed = subprocess.run(
            (node,) + typescript.FLAGS + ("--input-type=module", "--eval",
                                          script),
            cwd=REPO, capture_output=True, text=True,
            timeout=settings.timeout)
        self.assertEqual(0, completed.returncode, completed.stderr)
        summary = [line for line in completed.stdout.splitlines()
                   if line.startswith("pi-ts-summary ")]
        self.assertEqual(1, len(summary))
        step = run.Step("example", ["true"], suite=True)
        step._read(summary[0] + "\n")
        self.assertEqual([], step.unsupported)
        self.assertEqual([("needs a peer", "no peer here")], step.blocked)

    def test_a_summary_blocked_entry_is_blocked(self):
        step = self._step(
            'pi-ts-summary {"ran": 2, "failed": [], '
            '"skipped": ["case (mod): blocked: no node"]}\n')
        self.assertEqual(2, step.ran)
        self.assertEqual([("case (mod)", "no node")], step.blocked)


if __name__ == "__main__":
    unittest.main()
