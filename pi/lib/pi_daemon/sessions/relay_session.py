"""One relayed conversation: its child's PTY and its attached viewers."""

import threading
import time

from .shared_size import SharedSize


class RelaySession:
    """Buffers belong to viewers; the child owns the terminal."""

    def __init__(self, key, generation, child, limit, policy="smallest"):
        self.key = key
        self.generation = generation
        self.child = child
        self.limit = int(limit)
        self.size = SharedSize(policy)
        self.viewers = {}
        self.pending = {}
        self.inbox = bytearray()
        self.backlog = bytearray()
        self.closing = False
        self.deadline = None
        self.eof = False
        self.done = threading.Event()
        # Admission and liveness for the ask-only reaper: a reap offer is
        # only valid while the run's viewers and input have been unchanged
        # since it was written, and a claim keeps both out until it ends.
        self.activity_revision = 0
        self.activity_at = time.time()
        self.reap_claim = None

    def touch(self):
        """Record one attach, detach or accepted input."""
        self.activity_revision += 1
        self.activity_at = time.time()

    def viewer_count(self):
        return len(self.viewers)

    def add_viewer(self, viewer_id, connection, initial, first=None,
                   size=None):
        """A new viewer first receives what it missed while nobody watched;
        a viewer that opens on a repaint receives `first` instead."""
        self.viewers[viewer_id] = connection
        self.pending[viewer_id] = bytearray(
            self.backlog if first is None else first)
        self.backlog.clear()
        if initial:
            self.inbox += initial
        if size is not None:
            self.size.admit(viewer_id, *size)
        self.touch()

    def drop_viewer(self, viewer_id):
        connection = self.viewers.pop(viewer_id, None)
        self.pending.pop(viewer_id, None)
        self.size.forget(viewer_id)
        if connection is not None:
            _close(connection)
            self.touch()

    def release_viewer(self, viewer_id):
        """Hand one viewer over unclosed: its socket and its size."""
        connection = self.viewers.pop(viewer_id)
        self.pending.pop(viewer_id, None)
        return connection, self.size.forget(viewer_id)

    def adopt_viewer(self, viewer_id, connection, first, entry):
        """Take a viewer another run released, starting from `first`."""
        self.viewers[viewer_id] = connection
        self.pending[viewer_id] = bytearray(first)
        if entry is not None:
            self.size.admit(viewer_id, *entry)

    def broadcast(self, data):
        """Fan out one chunk, dropping viewers that cannot keep up."""
        if not self.viewers:
            self.backlog += data
            if len(self.backlog) > self.limit:
                del self.backlog[:len(self.backlog) - self.limit]
            return []
        dropped = []
        for viewer_id in list(self.viewers):
            pending = self.pending[viewer_id]
            pending += data
            if len(pending) > self.limit:
                dropped.append(viewer_id)
        for viewer_id in dropped:
            self.drop_viewer(viewer_id)
        return dropped

    def feed(self, data):
        """Queue bytes for the PTY; False when no child can take them."""
        if self.closing or self.reap_claim is not None:
            return False
        if data:
            self.touch()
        self.inbox += data
        if len(self.inbox) > self.limit:
            excess = len(self.inbox) - self.limit
            del self.inbox[:excess]
        return True


def _close(connection):
    try:
        connection.close()
    except OSError:
        pass
