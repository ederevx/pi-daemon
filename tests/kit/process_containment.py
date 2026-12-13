#!/usr/bin/env python3
"""The process tree one job owns, and how its deadline ends it.

A test file may start helpers of its own — a fixture daemon, a shell, a
child that sleeps past the test — so ending the file means ending what it
started, not just the process that was launched.

POSIX: the child leads a new session, and its process group holds every
helper that did not leave the group deliberately. The deadline signals
the group, and the group is re-checked after the leader is gone: a leader
that exited says nothing about the children it left behind, and an
unreaped leader is a zombie that still counts as a member of its group.

Windows: the tree is owned from creation by a job object, because a
process that starts before it is assigned can escape; `windows` owns that
launch and its rollback.

A descendant that deliberately creates a session of its own is outside
both (only a cgroup or a job object held by someone above it would keep
it), and the suite that proves containment names that limit.
"""

import os
import signal
import subprocess
import time


class ContainmentFailure(Exception):
    """A job's tree could not be shown to be gone."""


class IncompleteRollback(ContainmentFailure):
    """A failed launch whose process has not been shown to be gone.

    The rollback could not establish termination, so the object it was
    recovering is carried here: whoever owns the failure must finish the
    bounded recovery, and keep the job's scratch tree, rather than
    releasing a process nobody can account for.
    """

    def __init__(self, message, containment):
        super().__init__(message)
        self.containment = containment


class Containment:
    """One job's process tree, from launch until it is shown to be gone."""

    def __init__(self, child, poll, job=None, api=None):
        self.child = child
        self.poll = poll
        self.job = job
        self.api = api
        self.group = child.pid if os.name == "posix" else None

    @classmethod
    def start(cls, command, cwd, environment_map, log, poll, grace):
        """Launch one job as the leader of a tree this object owns.

        The launch is transactional: when it raises, no process it created
        is still running, so a caller may release the job's scratch tree.
        The one exception is `IncompleteRollback`, which carries the object
        it could not end; that caller adopts it and finishes the bounded
        recovery, and keeps the scratch tree until it succeeds.
        """
        if os.name == "nt":
            from . import windows

            api = windows.WindowsApi()
            child, job = windows.launch(
                api, command, cwd, environment_map, log, grace, poll)
            return cls(child, poll, job=job, api=api)
        return cls(subprocess.Popen(
            list(command), cwd=cwd, env=environment_map,
            stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
            start_new_session=True), poll)

    def wait(self, deadline, grace):
        """Wait for the leader; True when the deadline stopped the tree."""
        try:
            self.child.wait(timeout=deadline)
            return False
        except subprocess.TimeoutExpired:
            self.stop(grace)
            return True

    def stop(self, grace):
        """End the tree and prove it is gone, within the grace period."""
        if os.name == "posix":
            self._stop_group(grace)
        else:
            self._stop_job(grace)

    def sweep(self, grace):
        """End whatever the leader left behind once it has exited.

        A finished job owns nothing after it: a helper still running is a
        leak the deadline never saw, because its leader stopped waiting.
        """
        if os.name == "posix":
            if _group_exists(self.group):
                self._stop_group(grace)
        elif self.job is not None:
            handle = self.job
            try:
                self.api.close(handle)
                self.job = None
            except Exception as error:  # noqa: BLE001 - the close owns it
                raise ContainmentFailure("%s: %s" % (type(error).__name__, error))

    def recover(self, grace):
        """Finish an incomplete Windows launch rollback, bounded.

        A launch that could not show its process gone is not a tree to
        close: it is a direct child that must be ended and waited for. The
        object keeps whatever the retry could not release.
        """
        problems, unresolved = self.child.recover(self.job, grace)
        if not unresolved:
            self.job = None
        return problems, unresolved

    def close(self):
        """Release what this object holds; on Windows, that ends the tree.

        Every release is attempted; a handle that could not be released is
        kept, so the failure names an object someone still owns.
        """
        problems = []
        if self.job is not None:
            handle = self.job
            try:
                self.api.close(handle)
                self.job = None
            except Exception as error:  # noqa: BLE001 - report, keep owning
                problems.append("%s: %s" % (type(error).__name__, error))
        if os.name != "posix" and getattr(self.child, "close", None):
            try:
                self.child.close()
            except Exception as error:  # noqa: BLE001 - report, keep owning
                problems.append("%s: %s" % (type(error).__name__, error))
        if problems:
            raise ContainmentFailure("; ".join(problems))

    def gone(self, grace):
        """Whether anything this job started is still running."""
        if os.name == "posix":
            return not _group_exists(self.group)
        return self.child.poll() is not None

    def _stop_group(self, grace):
        if not _group_exists(self.group):
            _reap(self.child, grace)
            return
        self._signal_group(signal.SIGTERM)
        if self._quiet(grace):
            return
        self._signal_group(signal.SIGKILL)
        if not self._quiet(grace):
            raise ContainmentFailure(
                "process group %d outlived SIGKILL" % (self.group,))

    def _quiet(self, grace):
        """Whether the group is empty, reaping the leader as it leaves.

        An unreaped leader is a zombie, and a zombie still counts as a
        member of its group: the group is only empty once the leader has
        been collected, so waiting reaps it as it exits.
        """
        if _wait_until(lambda: not _group_exists(self.group), grace, self.poll,
                       reap=self.child):
            _reap(self.child, grace)
            return True
        return False

    def _signal_group(self, number):
        """Signal the group; a group that is already gone is not an error."""
        try:
            os.killpg(self.group, number)
        except ProcessLookupError:
            return
        except OSError as error:
            raise ContainmentFailure(
                "cannot signal process group %d: %s" % (self.group, error))

    def _stop_job(self, grace):
        if self.job is not None:
            handle = self.job
            try:
                self.api.close(handle)
                self.job = None
            except Exception as error:  # noqa: BLE001 - the close owns it
                raise ContainmentFailure("%s: %s" % (type(error).__name__, error))
        if not _wait_until(lambda: self.child.poll() is not None, grace,
                           self.poll):
            self.child.kill()
        _reap(self.child, grace)


def _wait_until(predicate, grace, poll, reap=None):
    """Poll a predicate for at most `grace` seconds, reaping as we look."""
    deadline = time.monotonic() + grace
    while time.monotonic() < deadline:
        if reap is not None:
            reap.poll()
        if predicate():
            return True
        time.sleep(poll)
    if reap is not None:
        reap.poll()
    return predicate()


def _reap(child, grace):
    """Reap the leader within the grace period, or say it would not leave."""
    try:
        child.wait(timeout=grace)
    except subprocess.TimeoutExpired:
        raise ContainmentFailure("the job's leader was never reaped")


def _group_exists(group):
    """Whether any process is left in a group (signal 0 only probes)."""
    try:
        os.killpg(group, 0)
    except ProcessLookupError:
        return False
    except OSError:
        return True
    return True
