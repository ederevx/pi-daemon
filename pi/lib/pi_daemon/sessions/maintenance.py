"""The periodic maintenance pass: durable state expiry and the idle offers."""

import sys
import threading
import time
import traceback


class SessionMaintenance:
    """One worker owns the cadence; every artifact keeps its own owner.

    A pass expires stopped state past the store window and, when a reaper is
    composed, asks the sessions that have been idle past their own window to
    reap themselves. A pass that fails changes neither the daemon nor the
    next pass: the artifacts are reclaimed on the following sweep.
    """

    def __init__(self, store, config, reaper=None, preserve_file=None,
                 expire_mailboxes=None):
        self._store = store
        self._config = config
        self._reaper = reaper
        self._preserve = preserve_file or (lambda _file: False)
        self._expire_mailboxes = expire_mailboxes
        self._stopping = threading.Event()
        self._thread = None

    def start(self):
        """Sweep once now, then at the configured cadence."""
        if self._config.session_maintenance_interval <= 0:
            return
        self._thread = threading.Thread(target=self._loop,
                                        name="session-maintenance",
                                        daemon=True)
        self._thread.start()

    def stop(self):
        self._stopping.set()
        if self._thread is not None:
            self._thread.join(timeout=self._config.cancel_grace + 1.0)
            self._thread = None

    def sweep(self, now=None):
        """One pass, in the order the artifacts depend on each other."""
        now = time.time() if now is None else now
        # Each artifact owns its own failure: a reaper that raises cannot
        # keep mailboxes from being reclaimed, and the reverse holds too.
        if self._expire_mailboxes is not None:
            try:
                self._expire_mailboxes(now)
            except Exception:
                traceback.print_exc(file=sys.stderr)
        if self._reaper is not None:
            try:
                self._reaper.sweep(now)
            except Exception:
                traceback.print_exc(file=sys.stderr)
        return self._store.prune_expired(now, preserve_file=self._preserve)

    def _loop(self):
        # The first pass is already due: a daemon that just started may have
        # inherited a store no previous run swept. A pass that fails is named
        # on stderr and the cadence continues, so one bad artifact cannot keep
        # every later artifact from being reclaimed.
        while not self._stopping.is_set():
            try:
                self.sweep()
            except Exception:
                traceback.print_exc(file=sys.stderr)
            if self._stopping.wait(self._config.session_maintenance_interval):
                return
