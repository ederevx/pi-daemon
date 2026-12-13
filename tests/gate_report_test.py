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
import tempfile
import unittest

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import run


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
        scratch = tempfile.mkdtemp(prefix="pdt-report-",
                                   dir=run.isolation.host_scratch())
        try:
            case = os.path.join(scratch, "blocked.test.ts")
            with open(case, "w", encoding="utf-8") as handle:
                handle.write(
                    'import { skip, test } from "%s";\n'
                    'test("needs a peer", () => skip("blocked: no peer here"));\n'
                    % os.path.join(REPO, "tests", "ts", "harness.ts"))
            result_path = os.path.join(scratch, "result.json")
            completed = subprocess.run(
                (node, "--experimental-strip-types",
                 "--experimental-transform-types",
                 os.path.join(REPO, "tests", "kit", "run-file.ts"),
                 os.path.join(REPO, "tests", "ts", "harness.ts"), case),
                cwd=REPO, capture_output=True, text=True, timeout=120,
                env=dict(os.environ, PI_TEST_RESULT_FILE=result_path))
            self.assertEqual(0, completed.returncode, completed.stderr)
            summary = [line for line in completed.stdout.splitlines()
                       if line.startswith("pi-ts-summary ")]
            self.assertEqual(1, len(summary))
            step = run.Step("example", ["true"], suite=True)
            step._read(summary[0] + "\n")
            self.assertEqual([], step.unsupported)
            self.assertEqual([("needs a peer", "no peer here")], step.blocked)
        finally:
            shutil.rmtree(scratch, ignore_errors=True)

    def test_a_summary_blocked_entry_is_blocked(self):
        step = self._step(
            'pi-ts-summary {"ran": 2, "failed": [], '
            '"skipped": ["case (mod): blocked: no node"]}\n')
        self.assertEqual(2, step.ran)
        self.assertEqual([("case (mod)", "no node")], step.blocked)


if __name__ == "__main__":
    unittest.main()
