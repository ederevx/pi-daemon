#!/usr/bin/env python3
"""One scratch tree and environment for every pi-daemon test process.

A test process must never read, write or signal the live host's daemon
roots: its daemon, tickets, tunnels, discovery entries and service-manager
answers all belong to this scratch tree. One class owns that tree and the
environment derived from it, so the suite runner and a module run on its
own isolate the same way. A module builds one in `setUpModule()` before
anything resolves a root from the environment.
"""

import os
import shutil
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from kit import environment  # noqa: E402

# The roots this suite owns beyond the policy every pi repository shares:
# a daemon's own state, runtime and service directories.
EXTRA_ROOTS = {
    "daemon-state": ("PI_DAEMON_STATE_DIR",),
    "daemon-runtime": ("PI_DAEMON_RUNTIME_DIR",),
    "services": ("PI_SERVICES_DIR",),
}


def policy():
    """This suite's environment policy: the common roots plus its own."""
    return environment.JobEnvironment(roots=EXTRA_ROOTS)


# Roots the suite owns. An inherited value names the live host's tree.
ROOT_VARIABLES = policy().root_variables()

# Names of a live service, a hosted session or an agent: an inherited value
# makes a test dial, signal or impersonate the host's daemon.
CLEARED_VARIABLES = policy().cleared


class ScratchEnvironment:
    """The suite's own equivalent of a host, and the environment for it."""

    def __init__(self, root=None):
        self.root = root or tempfile.mkdtemp(
            prefix="pdt-", dir=host_scratch())
        self.policy = policy()
        self._saved = None

    def path(self, name):
        return os.path.join(self.root, name)

    def environment(self):
        """The inherited environment with every owned root redirected.

        The policy itself belongs to the shared test kit, so a module run
        on its own and a test file run by the pool isolate identically.
        """
        return self.policy.build(self.root)

    def apply(self):
        """Redo this process's own environment, for a module run alone."""
        if self._saved is None:
            self._saved = dict(os.environ)
        environment = self.environment()
        for name in ROOT_VARIABLES:
            if name in environment:
                os.environ[name] = environment[name]
            else:
                os.environ.pop(name, None)
        for name in CLEARED_VARIABLES:
            os.environ.pop(name, None)

    def restore(self):
        if self._saved is None:
            return
        os.environ.clear()
        os.environ.update(self._saved)
        self._saved = None

    def cleanup(self):
        self.restore()
        shutil.rmtree(self.root, ignore_errors=True)


# This suite's own task directory under ~/.tmp when no harness provides one.
# Kept short: a case binds a unix socket several levels below it, inside the
# 108-byte socket path limit.
SCRATCH_TASK = "pdt"


def host_scratch():
    """The host's scratch directory: a harness-provided TMPDIR first, else
    this suite's directory under ~/.tmp, created on first use (never /tmp,
    never ~/tmp)."""
    scratch = os.environ.get("TMPDIR") or os.path.join(
        os.path.expanduser("~/.tmp"), SCRATCH_TASK)
    os.makedirs(scratch, exist_ok=True)
    return scratch
