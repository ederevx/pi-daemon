#!/usr/bin/env python3
"""How many test files this machine may run at once.

Every repository asks the same question and must get the same answer: the
processors this process may actually use, never a constant and never a
number copied from another host. GNU nproc is asked where it exists
because it accounts for a CPU quota that an affinity mask alone does not.

A Linux probe that cannot answer is treated as one processor rather than
falling back to an affinity count: the fallback could ignore the very
quota that made nproc worth asking, and a ceiling that is too high is
worse than a suite that runs one file at a time.
"""

import os
import subprocess
import sys

from . import configuration

# Set, these make nproc answer with a thread budget instead of a CPU count.
OPENMP_VARIABLES = ("OMP_NUM_THREADS", "OMP_THREAD_LIMIT")


def _library_count():
    """The standard library's own view of the usable processors."""
    process_count = getattr(os, "process_cpu_count", None)
    if process_count is not None:
        reported = process_count() or 0
        if reported > 0:
            return reported
    affinity = getattr(os, "sched_getaffinity", None)
    if affinity is not None:
        try:
            usable = len(affinity(0))
        except OSError:
            usable = 0
        if usable > 0:
            return usable
    return max(1, os.cpu_count() or 1)


def _probe_count(timeout):
    """nproc's answer, or None when it cannot be asked here."""
    if not sys.platform.startswith("linux"):
        return None
    environment = {
        name: value for name, value in os.environ.items()
        if name not in OPENMP_VARIABLES
    }
    try:
        probe = subprocess.run(
            ["nproc"], env=environment, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            timeout=timeout, check=False)
    except (OSError, subprocess.SubprocessError):
        return None
    if probe.returncode != 0:
        return None
    try:
        count = int(probe.stdout.decode("ascii", "replace").strip())
    except ValueError:
        return None
    return count if count >= 1 else None


def available(settings=None):
    """The processors this host lets a test suite use."""
    settings = settings or configuration.Configuration.from_environment()
    if sys.platform.startswith("linux"):
        probed = _probe_count(settings.probe_timeout)
        return probed if probed is not None else 1
    return _library_count()


def workers(jobs, requested=None, settings=None):
    """The smallest of the work, the host's ceiling and a request.

    A request may only lower the count: it cannot raise it past what the
    host has, and a suite never starts more workers than it has files.
    """
    if type(jobs) is not int or jobs < 1:
        raise ValueError("the job count must be a positive whole number")
    if requested is not None and (type(requested) is not int or requested < 1):
        raise ValueError("the worker request must be a positive whole number")
    settings = settings or configuration.Configuration.from_environment()
    limits = [jobs, available(settings)]
    # A configured count is a ceiling like a request: neither can raise the
    # host's own answer, and both may only lower it.
    if settings.jobs is not None:
        limits.append(settings.jobs)
    if requested is not None:
        limits.append(requested)
    return min(limits)
