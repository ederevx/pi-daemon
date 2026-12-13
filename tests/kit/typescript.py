#!/usr/bin/env python3
"""Node test files as jobs, and their documents as one suite.

The extension repositories write their suites against a harness of their
own — a registry of cases and its assertions. This file knows only the
three ends of that arrangement: the one question a suite answers about
itself, how one test file is launched under Node, and how the documents
those files leave behind add up. A repository keeps its harness and
declares a list of file names.

A file runs in a process of its own behind the same transform its
repository already used: the extension sources are TypeScript and Node
executes them only through type stripping, so those flags are the
runtime's requirement and move when it stops needing them.
"""

import os
import shutil

from . import result

# Node's own requirement, not a preference: the suites are TypeScript and
# this runtime executes them only behind these two experimental flags.
FLAGS = ("--experimental-strip-types", "--experimental-transform-types")

WORKER = "run-file.ts"
PROBE = "run-probe.ts"
SUFFIX = ".test.ts"


class NodeUnavailable(RuntimeError):
    """This host has no Node to run a TypeScript suite with."""


class TypeScriptSuite:
    """One repository's Node files, and the suite their results make."""

    def __init__(self, root, harness, timeout_seconds, executable=None,
                 worker=None):
        self.root = os.path.abspath(root)
        self.harness = os.path.abspath(harness)
        # The files live beside their harness, which is not the working
        # directory a case may read: a suite in tests/ts runs from the
        # repository root, as it always has.
        self.directory = os.path.dirname(self.harness)
        self.timeout_seconds = timeout_seconds
        self.executable = executable or shutil.which("node")
        self.worker = os.path.abspath(
            worker or os.path.join(os.path.dirname(__file__), WORKER))
        # The probe ships beside the worker: a copy that moves one moves both.
        self.probe = os.path.join(os.path.dirname(self.worker), PROBE)
        if os.path.islink(self.root) or not os.path.isdir(self.root):
            raise ValueError(
                "the suite root is missing, linked or not a directory: %s"
                % (self.root,))
        for path, label in ((self.harness, "harness"), (self.worker, "worker"),
                            (self.probe, "probe")):
            if os.path.islink(path) or not os.path.isfile(path):
                raise ValueError(
                    "the %s is missing, linked or not a regular file: %s"
                    % (label, path))
        if not self.executable:
            raise NodeUnavailable(
                "no node executable found; set one or install Node")

    def preflight_job(self, index=0):
        """One job that asks the harness whether its suite can run here.

        The suite-level decision, made before any file is submitted: a host
        that cannot run the suite reports that once, not once per file.
        """
        return result.Job(
            index=index, name="suite preflight",
            command=(self.executable,) + FLAGS + (self.probe, self.harness),
            cwd=self.root, timeout_seconds=self.timeout_seconds,
            kind=result.PREFLIGHT)

    def jobs(self, names, start=0):
        """One job per declared file, in the order the manifest gave them."""
        jobs = []
        for offset, name in enumerate(names):
            jobs.append(result.Job(
                index=start + offset, name=name,
                command=(self.executable,) + FLAGS + (
                    self.worker, self.harness,
                    os.path.join(self.directory, name)),
                cwd=self.root, timeout_seconds=self.timeout_seconds,
                kind=result.TYPESCRIPT))
        return tuple(jobs)

    @staticmethod
    def aggregate(results):
        """Every file's validated document as one suite, in job order."""
        return result.combine(results)


def read_preflight(outcome):
    """The suite-level reason a harness gave, or "" when its suite may run."""
    document = result.read_document(outcome)
    if not isinstance(document, dict) or set(document) != {"reason"}:
        raise ValueError("%s left no preflight answer" % (outcome.job.name,))
    reason = document["reason"]
    if not isinstance(reason, str):
        raise ValueError(
            "%s left a preflight answer that is not text" % (outcome.job.name,))
    return reason
