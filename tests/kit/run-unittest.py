#!/usr/bin/env python3
"""The kit's unittest worker: one module, its counts, one document.

agent-mem-struct's suite is unittest modules that import their siblings, so
the module must be loaded the way `python -m unittest discover` loads it:
with the suite directory on the path, so a bare sibling import resolves.
The supervisor launches this once per module and names the document's path
in the result owner's variable, so no adapter reproduces that layout.

unittest reports more than one thing per started test — subtests, fixtures,
expectations — so the counts are taken by a result that owes each started
case exactly one verdict, never by subtracting callbacks: a case with two
failed subtests is one failing case, and a class fixture that broke before
any case started is an unrunnable module, not a case nobody counted.
"""

import importlib
import json
import os
import sys
import traceback
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from kit import result  # noqa: E402

# The status a worker exits with when it could not run a suite at all.
UNRUNNABLE = result.UNRUNNABLE


class WorkerResult(unittest.TextTestResult):
    """unittest's own result, counted once per started case."""

    def __init__(self, stream, descriptions, verbosity):
        super().__init__(stream, descriptions, verbosity)
        self.passed = 0
        self.failed = []
        self.skipped_cases = []
        self.fixture_errors = []
        self._current = None
        self._current_failed = False
        self._skip_reasons = []

    def startTest(self, test):
        self._current = test
        self._current_failed = False
        self._skip_reasons = []
        super().startTest(test)

    def stopTest(self, test):
        # The case's verdict is only known now: a skip that arrived before
        # a failure loses to it, and a skip declared before any case began
        # belongs to a fixture, not to a case that ran.
        if self._skip_reasons and not self._current_failed:
            self.skipped_cases.append(result.Skipped(
                name=str(test), reason="; ".join(self._skip_reasons),
                kind=result.UNSUPPORTED, executed=True))
        super().stopTest(test)
        self._current = None
        self._skip_reasons = []

    def addSuccess(self, test):
        super().addSuccess(test)
        self.passed += 1

    def addExpectedFailure(self, test, err):
        super().addExpectedFailure(test, err)
        self.passed += 1

    def addSkip(self, test, reason):
        super().addSkip(test, reason)
        if self._current is None:
            # A class or module fixture skipped itself: nothing ran.
            self.skipped_cases.append(result.Skipped(
                name=str(test), reason=reason, kind=result.UNSUPPORTED,
                executed=False))
            return
        self._skip_reasons.append(reason)

    def addUnexpectedSuccess(self, test):
        super().addUnexpectedSuccess(test)
        self._fail(test)

    def addFailure(self, test, err):
        super().addFailure(test, err)
        self._fail(test)

    def addError(self, test, err):
        super().addError(test, err)
        if self._current is test:
            self._fail(test)
        else:
            self.fixture_errors.append("%s: %s" % (test, err[1]))

    def addSubTest(self, test, subtest, err):
        super().addSubTest(test, subtest, err)
        if err is not None:
            self._fail(test)

    def suite_result(self):
        """What this module measured, in the schema every worker shares."""
        return result.SuiteResult(
            ran=self.testsRun, passed=self.passed, failed=tuple(self.failed),
            skipped=tuple(self.skipped_cases)).validate()

    def _fail(self, test):
        """One failing verdict per started case, however it was reported."""
        if self._current_failed:
            return
        self._current_failed = True
        self.failed.append(str(test))


class UnittestWorker:
    """One module of one suite directory, run and counted."""

    def __init__(self, directory, name, result_path):
        self.directory = os.path.abspath(directory)
        self.name = name
        self.result_path = result_path

    def run(self):
        """Run the module under unittest's rules; the status to exit with."""
        try:
            suite = unittest.TestLoader().loadTestsFromModule(self._load())
        except unittest.SkipTest as skip:
            return self._report_skipped(skip)
        except Exception:  # noqa: BLE001 - the module never ran
            traceback.print_exc(file=sys.stderr)
            return UNRUNNABLE
        outcome = unittest.TextTestRunner(
            stream=sys.stderr, verbosity=2,
            resultclass=WorkerResult).run(suite)
        if outcome.fixture_errors:
            # No case count can describe a module whose fixtures broke.
            print("%s: fixtures failed: %s" % (
                self.name, "; ".join(outcome.fixture_errors)), file=sys.stderr)
            return UNRUNNABLE
        document = outcome.suite_result().document()
        self._write(document)
        return 0 if not document["failed"] else 1

    def _load(self):
        """The module, with its own directory where discovery puts it."""
        if self.directory not in sys.path:
            sys.path.insert(0, self.directory)
        stem = self.name[:-3] if self.name.endswith(".py") else self.name
        return importlib.import_module(stem)

    def _report_skipped(self, skip):
        """A module that skips itself at import time, as unittest reports it."""
        document = result.SuiteResult(
            ran=0, passed=0, failed=(),
            skipped=(result.Skipped(
                name=self.name, reason=str(skip),
                kind=result.UNSUPPORTED, executed=False),)).document()
        self._write(document)
        return 0

    def _write(self, document):
        """Create the document once; a second write is a defect, not a fix."""
        descriptor = os.open(
            self.result_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            json.dump(document, handle)
            handle.write("\n")


def main(argv):
    """argv: <suite directory> <module file name>."""
    if len(argv) != 3:
        print("usage: run-unittest.py <directory> <module.py>", file=sys.stderr)
        return UNRUNNABLE
    result_path = os.environ.get(result.RESULT_VARIABLE)
    if not result_path:
        print("%s is unset" % (result.RESULT_VARIABLE,), file=sys.stderr)
        return UNRUNNABLE
    return UnittestWorker(argv[1], argv[2], result_path).run()


if __name__ == "__main__":
    sys.exit(main(sys.argv))
