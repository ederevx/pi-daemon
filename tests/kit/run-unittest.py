#!/usr/bin/env python3
"""The kit's unittest worker: one module, its counts, one document.

agent-mem-struct's suite is unittest modules that import their siblings, so
the module must be loaded the way `python -m unittest discover` loads it:
with the suite directory on the path, so a bare sibling import resolves.
The supervisor launches this once per module and names the document's path
in PI_TEST_RESULT_FILE, the one name the Python side also declares.

unittest's own semantics are kept, because a suite that reported them
differently would be reporting a different suite: an expected failure
passes, an unexpected success fails, a skipped case ran, a class-level
error fails the module, and the exit status is unittest's.
"""

import importlib
import json
import os
import sys
import unittest

RESULT_VARIABLE = "PI_TEST_RESULT_FILE"
# A case unittest skipped ran and was not counted as passing.
SKIP_KIND = "unsupported"
# The status a worker exits with when it could not run a suite at all.
UNRUNNABLE = 2


class UnittestWorker:
    """One module of one suite directory, run and counted."""

    def __init__(self, directory, name, result_path):
        self.directory = os.path.abspath(directory)
        self.name = name
        self.result_path = result_path

    def run(self):
        """Run the module under unittest's rules; the status to exit with."""
        outcome = unittest.TextTestRunner(stream=sys.stderr, verbosity=2).run(
            unittest.TestLoader().loadTestsFromModule(self._load()))
        document = self._document(outcome)
        self._write(document)
        return 1 if document["failed"] else 0

    def _load(self):
        """The module, with its own directory where discovery puts it."""
        directory = self.directory
        if directory not in sys.path:
            sys.path.insert(0, directory)
        stem = self.name[:-3] if self.name.endswith(".py") else self.name
        return importlib.import_module(stem)

    def _document(self, outcome):
        """unittest's counts in the shape a suite result declares."""
        failed = [str(case) for case, _ in outcome.failures]
        failed += [str(case) for case, _ in outcome.errors]
        failed += [str(case) for case in outcome.unexpectedSuccesses]
        skipped = [
            {"name": str(case), "reason": reason, "kind": SKIP_KIND,
             "executed": True}
            for case, reason in outcome.skipped
        ]
        ran = outcome.testsRun
        return {"ran": ran, "passed": ran - len(failed) - len(skipped),
                "failed": failed, "skipped": skipped}

    def _write(self, document):
        """Create the document once; a second write is a defect, not a fix."""
        descriptor = os.open(
            self.result_path,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL,
            0o600)
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            json.dump(document, handle)
            handle.write("\n")


def main(argv):
    """argv: <suite directory> <module file name>."""
    if len(argv) != 3:
        print("usage: run-unittest.py <directory> <module.py>", file=sys.stderr)
        return UNRUNNABLE
    result_path = os.environ.get(RESULT_VARIABLE)
    if not result_path:
        print("%s is unset" % (RESULT_VARIABLE,), file=sys.stderr)
        return UNRUNNABLE
    return UnittestWorker(argv[1], argv[2], result_path).run()


if __name__ == "__main__":
    sys.exit(main(sys.argv))
