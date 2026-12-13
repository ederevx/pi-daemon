"""What the pool is given, and what it reports about each job.

A job is one test file (or one command) in a process of its own; an
outcome is what that process left behind. Both are immutable, so a stage
that replays outcomes in manifest order cannot be influenced by whichever
worker finished last.

A structured job — a TypeScript file or a Python module — reports its
counts in a document the worker writes. That document is untrusted input:
`read_result` refuses one that is missing, malformed, contradicts its own
cases, or reports no cases at all, because a process that exits zero has
not said that a suite passed.
"""

import json
import math
import os
from dataclasses import dataclass

TYPESCRIPT = "typescript"
UNITTEST = "unittest"
COMMAND = "command"
# A job that asks a suite-level question and writes the answer down: no test
# runs in it, so its document is not a suite result.
PREFLIGHT = "preflight"
KINDS = (TYPESCRIPT, UNITTEST, COMMAND, PREFLIGHT)
STRUCTURED = (TYPESCRIPT, UNITTEST, PREFLIGHT)

BLOCKED = "blocked"
UNSUPPORTED = "unsupported"
SKIP_KINDS = (BLOCKED, UNSUPPORTED)

# The one name through which a worker learns where to write its document.
RESULT_VARIABLE = "PI_TEST_RESULT_FILE"

# The status a structured worker exits with when it could not run a suite
# at all: no document, and an infrastructure failure rather than a verdict.
UNRUNNABLE = 2


@dataclass(frozen=True)
class Job:
    """One file or command the pool may run on its own."""

    index: int
    name: str
    command: tuple
    cwd: str
    timeout_seconds: float
    kind: str = COMMAND

    def __post_init__(self):
        if type(self.index) is not int or self.index < 0:
            raise ValueError("a job index must be a nonnegative whole number")
        if not isinstance(self.name, str) or not self.name.strip():
            raise ValueError("a job needs a name")
        if not isinstance(self.command, tuple) or not self.command:
            raise ValueError("a command must be a nonempty tuple")
        for part in self.command:
            if not isinstance(part, str) or "\0" in part:
                raise ValueError("a command contains a value that is not a string")
        if not self.command[0]:
            raise ValueError("a command needs an executable")
        if not isinstance(self.cwd, str) or not self.cwd:
            raise ValueError("a job needs a working directory")
        if self.kind not in KINDS:
            raise ValueError("unknown job kind: %r" % (self.kind,))
        deadline = self.timeout_seconds
        if (type(deadline) not in (int, float)
                or not math.isfinite(deadline) or deadline <= 0):
            raise ValueError("a job needs a finite positive deadline")


@dataclass(frozen=True)
class Outcome:
    """What one job's process did, and where its evidence is."""

    job: Job
    returncode: int = None
    log_path: str = ""
    elapsed_seconds: float = 0.0
    scratch_path: str = ""
    result_path: str = ""
    error: str = ""

    def __post_init__(self):
        if self.returncode is not None and type(self.returncode) is not int:
            raise ValueError("a return code is a whole number or absent")

    @property
    def failed(self):
        """A job failed when the pool could not run it, its process did not
        exit zero, or it never got as far as a process."""
        return bool(self.error) or self.returncode != 0

    @property
    def status(self):
        """This process's own outcome: never a suite verdict."""
        return "failed" if self.failed else "passed"


@dataclass(frozen=True)
class Skipped:
    """One case a file did not execute, and why."""

    name: str
    reason: str
    kind: str = UNSUPPORTED
    # A case declared unsupported at registration never ran; a case that
    # reported blocked while running did run and counts toward `ran`.
    executed: bool = False

    def __post_init__(self):
        if not isinstance(self.name, str) or not self.name.strip():
            raise ValueError("a skipped case needs a name")
        if not isinstance(self.reason, str):
            raise ValueError("a skipped case needs a reason string")
        if self.kind not in SKIP_KINDS:
            raise ValueError("unknown skip kind: %r" % (self.kind,))
        if type(self.executed) is not bool:
            raise ValueError("a skipped case says whether it executed")


@dataclass(frozen=True)
class SuiteResult:
    """One test file's registry, as that file measured it."""

    ran: int = 0
    passed: int = 0
    failed: tuple = ()
    skipped: tuple = ()

    def validate(self):
        """Refuse a result that contradicts its own cases."""
        for value in (self.ran, self.passed):
            if type(value) is not int or value < 0:
                raise ValueError("a suite count must be a nonnegative whole number")
        if self.passed > self.ran:
            raise ValueError("a suite passed more cases than it ran")
        if not isinstance(self.failed, tuple):
            raise ValueError("failed cases are a tuple of names")
        for name in self.failed:
            if not isinstance(name, str) or not name.strip():
                raise ValueError("a failed case needs a name")
        if not isinstance(self.skipped, tuple):
            raise ValueError("skipped cases are a tuple")
        for entry in self.skipped:
            if not isinstance(entry, Skipped):
                raise ValueError("a skipped case is not a Skipped record")
        executed = len([entry for entry in self.skipped if entry.executed])
        total = self.passed + len(self.failed) + executed
        if self.ran != total:
            raise ValueError(
                "a suite result does not add up: ran %d, counted %d"
                % (self.ran, total))
        return self

    def document(self):
        """The wire form the loader writes and the pool reads back."""
        self.validate()
        return {
            "ran": self.ran,
            "passed": self.passed,
            "failed": list(self.failed),
            "skipped": [
                {
                    "name": entry.name,
                    "reason": entry.reason,
                    "kind": entry.kind,
                    "executed": entry.executed,
                }
                for entry in self.skipped
            ],
        }

    @classmethod
    def parse(cls, document):
        """A result read back from a file: every field, its exact type."""
        if not isinstance(document, dict):
            raise ValueError("a suite result must be an object")
        if set(document) != {"ran", "passed", "failed", "skipped"}:
            raise ValueError("a suite result carries exactly four fields")
        failed = document["failed"]
        skipped = document["skipped"]
        if not isinstance(failed, list) or not isinstance(skipped, list):
            raise ValueError("a suite result's cases are lists")
        for name in failed:
            if not isinstance(name, str) or not name.strip():
                raise ValueError("a failed case needs a name")
        cases = []
        for entry in skipped:
            if not isinstance(entry, dict):
                raise ValueError("a skipped case must be an object")
            if set(entry) != {"name", "reason", "kind", "executed"}:
                raise ValueError("a skipped case carries exactly four fields")
            cases.append(Skipped(
                name=entry["name"], reason=entry["reason"],
                kind=entry["kind"], executed=entry["executed"]))
        return cls(
            ran=document["ran"], passed=document["passed"],
            failed=tuple(failed), skipped=tuple(cases)).validate()


def combine(results):
    """Every file's result as one suite total, in manifest order."""
    ran = 0
    passed = 0
    failed = []
    skipped = []
    for result in results:
        checked = result.validate()
        ran += checked.ran
        passed += checked.passed
        failed.extend(checked.failed)
        skipped.extend(checked.skipped)
    return SuiteResult(
        ran=ran, passed=passed, failed=tuple(failed), skipped=tuple(skipped))


def read_document(outcome):
    """The document a structured job left behind, or a refusal.

    The document must be the one the supervisor allocated: a regular,
    non-link file directly inside that job's scratch tree. A worker that
    wrote nothing, or wrote something that does not parse, has not reported
    anything, whatever its exit status.
    """
    name = outcome.job.name
    if not outcome.result_path or not outcome.scratch_path:
        raise ValueError("%s left no result path" % (name,))
    path = outcome.result_path
    if os.path.islink(path) or not os.path.isfile(path):
        raise ValueError("%s left no result document" % (name,))
    if os.path.dirname(os.path.realpath(path)) != os.path.realpath(
            outcome.scratch_path):
        raise ValueError(
            "%s left a result outside its scratch tree" % (name,))
    try:
        with open(path, "rb") as handle:
            return json.loads(handle.read().decode("utf-8"))
    except (OSError, ValueError) as error:
        raise ValueError("%s left an unreadable result: %s" % (name, error))


def read_result(outcome):
    """The suite result a structured job left behind, or a refusal.

    A job that declared no cases has not reported a suite, whatever its
    exit status: the document is read as the counts it claims, and a claim
    of nothing is a coverage hole rather than a pass.
    """
    parsed = SuiteResult.parse(read_document(outcome))
    if parsed.ran == 0 and not parsed.failed and not parsed.skipped:
        raise ValueError("%s declared no cases" % (outcome.job.name,))
    return parsed
