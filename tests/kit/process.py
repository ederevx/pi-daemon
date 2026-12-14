"""One job, one process, one private environment.

A test file that stubs its own home, temp directory, state, ports and
clocks cannot be trusted to share a process with its siblings, so every
job runs in a fresh interpreter under a scratch tree of its own. The
child's output goes to a file: a large log must neither fill a pipe the
pool forgot to drain nor print into the report the parent is assembling.

A structured job is told, through one environment variable, which file
its result document belongs in; the supervisor allocates that path, so no
adapter has to reproduce the storage layout.

This object owns the trees it allocated: it records each one, and only a
recorded tree can be removed. A tree survives to the report when a
process ran in it, and is released when none did, so a defect anywhere in
setup cannot leave scratch behind or hide the tree it did create.
"""

import os
import shutil
import signal
import stat
import tempfile
import threading
import time

from . import configuration
from . import environment
from . import process_containment
from . import result

SCRATCH_PREFIX = "pikit-"
LOG_NAME = "output.log"
RESULT_NAME = "result.json"


def _signal_name(returncode):
    """The name of the signal that ended a process, when one did."""
    if returncode is None or returncode >= 0:
        return ""
    try:
        return signal.Signals(-returncode).name
    except ValueError:
        return "signal %d" % (-returncode,)


def _describe(error):
    """One problem, in the form the report shows it."""
    return "%s: %s" % (type(error).__name__, error)


def _remove_read_only(function, path, exc_info):
    """Retry removal of a Windows read-only regular file."""
    error = exc_info[1]
    if function is not os.unlink or not isinstance(error, PermissionError) \
            or getattr(error, "winerror", None) != 5:
        raise error
    status = os.lstat(path)
    attributes = status.st_file_attributes
    if not stat.S_ISREG(status.st_mode) \
            or attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT \
            or not attributes & stat.FILE_ATTRIBUTE_READONLY:
        raise error
    os.chmod(path, stat.S_IWRITE)
    function(path)


class Process:
    """Launches one job under its own scratch tree and deadline."""

    def __init__(self, scratch_root, settings=None, job_environment=None):
        self.scratch_root = scratch_root
        self.settings = settings or configuration.Configuration.from_environment()
        self.job_environment = job_environment or environment.JobEnvironment()
        self._allocations = set()
        self._unresolved = {}
        self._lock = threading.Lock()

    def execute(self, job):
        """Run one job to completion, its deadline, or a refusal to start."""
        started = time.monotonic()
        directory = self._allocate()
        log_path = os.path.join(directory, LOG_NAME)
        result_path = os.path.join(directory, RESULT_NAME)
        run = None
        problems = []
        timed_out = False
        scratch = ""
        incomplete = False
        try:
            try:
                child_environment = self.job_environment.build(directory)
                child_environment.pop(result.RESULT_VARIABLE, None)
                if job.kind in result.STRUCTURED:
                    child_environment[result.RESULT_VARIABLE] = result_path
                with open(log_path, "wb") as log:
                    run = process_containment.Containment.start(
                        job.command, job.cwd, child_environment, log,
                        self.settings.poll_interval, self.settings.stop_grace)
                    timed_out = run.wait(
                        job.timeout_seconds, self.settings.stop_grace)
            except process_containment.IncompleteRollback as failure:
                # The launch could not show its process gone: keep the object
                # it still owns, so this job's cleanup owns it after all.
                run = failure.containment
                incomplete = True
                problems.append(_describe(failure))
            except Exception as failure:  # noqa: BLE001 - one job's failure
                problems.append(_describe(failure))
        finally:
            # Release what this job holds whatever ended it, including an
            # interruption: a tree no one ends is a leak, not a diagnosis.
            if incomplete:
                # A direct child that was never assigned to its job object
                # must be ended and waited for, not closed like a tree.
                scratch = directory
                try:
                    recovery, unresolved = run.recover(self.settings.stop_grace)
                except Exception as failure:  # noqa: BLE001 - one diagnosis
                    recovery, unresolved = [], True
                    problems.append("containment recovery: %s" % (_describe(failure),))
                problems.extend(recovery)
                if unresolved:
                    problems.append("process termination remains unconfirmed")
                    self._retain_unresolved(directory, run)
            elif run is not None:
                scratch = directory
                try:
                    run.sweep(self.settings.stop_grace)
                except Exception as failure:  # noqa: BLE001 - one diagnosis
                    problems.append("containment sweep: %s" % (_describe(failure),))
                try:
                    run.close()
                except Exception as failure:  # noqa: BLE001 - one diagnosis
                    problems.append("containment close: %s" % (_describe(failure),))
            else:
                try:
                    self._discard(directory)
                except Exception as failure:  # noqa: BLE001 - keep evidence
                    scratch = directory
                    problems.append("scratch: %s" % (_describe(failure),))
        if run is None:
            return result.Outcome(
                job=job, returncode=None, elapsed_seconds=time.monotonic() - started,
                log_path=log_path if scratch else "",
                scratch_path=scratch, result_path=result_path if scratch else "",
                error="could not start: %s" % (
                    "; ".join(problems) or "no reason reported",))
        ended = _signal_name(run.child.returncode)
        if timed_out:
            problems.insert(0, "past its %g-second deadline and stopped" % (
                job.timeout_seconds,))
        elif ended:
            problems.insert(0, "ended by %s" % (ended,))
        return result.Outcome(
            job=job, returncode=run.child.returncode, log_path=log_path,
            elapsed_seconds=time.monotonic() - started,
            scratch_path=directory, result_path=result_path,
            error="; ".join(problems))

    def failure(self, job, error):
        """The outcome of a job the pool itself could not run."""
        return result.Outcome(job=job, returncode=None, error=_describe(error))

    def cleanup(self, outcome):
        """Remove a tree this supervisor allocated, and never another's.

        A tree that still stands for an unconfirmed process is evidence, not
        rubbish: it is refused until that process is shown to be gone.
        """
        if not outcome.scratch_path:
            return
        path = os.path.realpath(outcome.scratch_path)
        with self._lock:
            if path in self._unresolved:
                raise ValueError(
                    "refusing to remove %s: a process it owns is unconfirmed"
                    % (path,))
        self._remove(outcome.scratch_path, claimed=True)

    def _retain_unresolved(self, directory, run):
        """Record a tree whose process has not been shown to be gone."""
        with self._lock:
            self._unresolved[os.path.realpath(directory)] = run

    def _allocate(self):
        """A fresh tree, recorded as this supervisor's before it is used."""
        directory = tempfile.mkdtemp(
            prefix=SCRATCH_PREFIX, dir=self.scratch_root)
        with self._lock:
            self._allocations.add(os.path.realpath(directory))
        return directory

    def _discard(self, directory):
        """Release a tree no process ran in."""
        if self._remove(directory, claimed=True):
            return

    def _remove(self, directory, claimed=False):
        """Delete one recorded tree, refusing anything that is not one."""
        path = os.path.realpath(directory)
        root = os.path.realpath(self.scratch_root)
        if claimed:
            with self._lock:
                if path not in self._allocations:
                    raise ValueError(
                        "refusing to remove %s: not this pool's allocation"
                        % (path,))
                # Claimed under the lock, so two cleanups cannot both pass.
                self._allocations.discard(path)
        if os.path.dirname(path) != root:
            raise ValueError(
                "refusing to remove %s: not directly inside %s" % (path, root))
        if not os.path.basename(path).startswith(SCRATCH_PREFIX):
            raise ValueError(
                "refusing to remove %s: not a pool allocation" % (path,))
        if os.path.islink(directory):
            raise ValueError("refusing to remove a link: %s" % (directory,))
        try:
            if os.name == "nt":
                shutil.rmtree(path, onerror=_remove_read_only)
            else:
                shutil.rmtree(path)
        except BaseException:
            with self._lock:
                self._allocations.add(path)
            raise
        return True
