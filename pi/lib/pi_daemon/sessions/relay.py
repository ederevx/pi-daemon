"""The single relay thread: select, pump, and never block on one peer."""

import os
import select
import socket
import threading
import time
import uuid

from .relay_session import RelaySession

# A carried viewer repaints from a cleared screen: the old conversation's
# queued output is dropped and the clear sequence leads the new one.
CLEAR_SEQ = b"\x1b[H\x1b[2J\x1b[m"


def stepped_size(cols, rows):
    """A size one step away from the real one.

    A terminal reports a resize to its child only when the size really
    changes, so a repaint steps away and the caller restores the real
    size after a pause. The width steps first: pi's TUI re-renders a
    width change on every terminal, and skips the repaint of a height
    change under Termux.
    """
    cols, rows = int(cols), int(rows)
    if cols > 1:
        return cols - 1, rows
    if rows > 1:
        return cols, rows - 1
    return cols, rows + 1


class SessionRelay:
    """All PTY traffic crosses one thread; every request is a ticket."""

    def __init__(self, config):
        self._config = config
        self._lock = threading.Lock()
        self._commands = []
        self._wake_read = None
        self._wake_write = None
        self._sessions = {}
        # A nudged size still owes its restore: keyed by session, so a
        # session that ends drops the debt with it.
        self._repaints = {}
        self._thread = None
        self._stopping = threading.Event()

    # -- public surface (called from request and watcher threads) ----------

    def start(self):
        # A socket pair, not a pipe: the relay selects on Windows too, and
        # Windows select only accepts sockets. Both ends are non-blocking
        # because the wake is written from request threads too: a blocking
        # send would hold them behind a loop that has not drained yet.
        self._wake_read, self._wake_write = socket.socketpair()
        self._wake_read.setblocking(False)
        self._wake_write.setblocking(False)
        self._thread = threading.Thread(target=self._loop, name="session-relay",
                                        daemon=True)
        self._thread.start()

    def stop(self):
        self._stopping.set()
        self._wake()
        if self._thread is not None:
            self._thread.join(timeout=self._config.cancel_grace + 1.0)
        self._close_wake()

    def register(self, key, generation, child):
        self._call(lambda: self._register(key, generation, child))

    def attach(self, key, generation, connection, initial=b"", size=None,
               repaint=False, viewer_id=None):
        viewer_id = viewer_id or uuid.uuid4().hex
        connection.setblocking(False)
        accepted = self._call(lambda: self._attach(
            key, generation, viewer_id, connection, initial, size, repaint))
        # A refused upgrade closed the socket: the caller must not count a
        # viewer that will never receive a byte.
        return viewer_id if accepted else None

    def detach(self, key, viewer_id):
        self._call(lambda: self._detach(key, viewer_id))

    def reap_activity(self, key, generation):
        """The viewers and last moment of activity of one exact run."""
        return self._call(lambda: self._activity(key, generation))

    def claim_reap(self, key, generation, revision, request_id):
        """Close a run's admission until the requested reap ends it."""
        return bool(self._call(
            lambda: self._claim(key, generation, revision, request_id)))

    def release_reap(self, key, generation, request_id):
        """Hand back a claim whose ending never happened."""
        return bool(self._call(
            lambda: self._release(key, generation, request_id)))

    def input(self, key, data):
        return self._call(lambda: self._input(key, data))

    def resize(self, key, cols, rows, viewer_id=None):
        """One terminal's size: the run holding it and the size its child
        is given, or None when no run holds it."""
        return self._call(lambda: self._resize(key, cols, rows, viewer_id))

    def finish(self, key):
        """Drain what the child wrote, then release its viewers."""
        session = self._call(lambda: self._begin_finish(key))
        if session is not None:
            session.done.wait(timeout=self._config.settle_grace + 2.0)

    def viewer_count(self, key):
        return int(self._call(lambda: self._count(key)) or 0)

    def close(self, key):
        self._call(lambda: self._complete(key))

    def drop_viewers(self, key):
        self._call(lambda: self._drop_viewers(key))

    def carry_viewers(self, source_key, source_generation, target_key,
                      target_generation, cols, rows):
        """Move every viewer to another conversation, repainting it.

        Both generations are checked on the relay thread, so a name
        reused under the same key is never carried into.
        """
        return self._call(
            lambda: self._carry_viewers(source_key, source_generation,
                                        target_key, target_generation,
                                        cols, rows))

    # -- tickets -----------------------------------------------------------

    def _call(self, operation, timeout=5.0):
        if self._stopping.is_set():
            return None
        ticket = [None, None, threading.Event()]
        with self._lock:
            self._commands.append((ticket, operation))
        self._wake()
        if not ticket[2].wait(timeout):
            raise TimeoutError("the relay did not answer")
        result, failure = ticket[0], ticket[1]
        if failure is not None:
            raise failure
        return result

    def _wake(self):
        if self._wake_write is None:
            return
        try:
            self._wake_write.send(b"x")
        except (BlockingIOError, InterruptedError):
            # The pairing byte is already queued: one wake covers both.
            pass
        except OSError:
            pass

    def _drain(self):
        with self._lock:
            commands, self._commands = self._commands, []
        for ticket, operation in commands:
            self._run(ticket, operation)

    def _run(self, ticket, operation):
        try:
            ticket[0] = operation()
        except Exception as failure:
            ticket[1] = failure
        ticket[2].set()

    # -- commands (run on the relay thread) --------------------------------

    def _register(self, key, generation, child):
        self._sessions[key] = RelaySession(
            key, generation, child, self._config.relay_buffer_bytes,
            self._config.relay_size_policy)
        return True

    def _attach(self, key, generation, viewer_id, connection, initial,
                size=None, repaint=False):
        session = self._sessions.get(key)
        if session is None or session.generation != generation \
                or session.closing or session.reap_claim is not None:
            _close(connection)
            return False
        # A repainting viewer starts from a cleared screen: the backlog was
        # diffed against a screen this terminal never had.
        session.add_viewer(viewer_id, connection, initial,
                           CLEAR_SEQ if repaint else None, size)
        if repaint:
            self._nudge(session, *size)
        else:
            self._settle(session)
        return True

    def _detach(self, key, viewer_id):
        session = self._sessions.get(key)
        if session is not None:
            session.drop_viewer(viewer_id)
        return True

    def _activity(self, key, generation):
        session = self._sessions.get(key)
        if session is None or session.closing \
                or session.generation != generation:
            return None
        return {"viewers": session.viewer_count(),
                "revision": session.activity_revision,
                "at": session.activity_at}

    def _claim(self, key, generation, revision, request_id):
        """Admit one reap, only for the run and episode the offer named."""
        session = self._sessions.get(key)
        if session is None or session.closing \
                or session.generation != generation:
            return False
        if session.reap_claim == request_id:
            return True
        if session.reap_claim is not None or session.viewer_count() \
                or session.activity_revision != revision:
            return False
        session.reap_claim = request_id
        return True

    def _release(self, key, generation, request_id):
        session = self._sessions.get(key)
        if session is None or session.generation != generation \
                or session.reap_claim != request_id:
            return False
        session.reap_claim = None
        session.touch()
        return True

    def _input(self, key, data):
        """Queue bytes for the child; False when the relay holds no such run."""
        session = self._sessions.get(key)
        if session is None:
            return False
        return session.feed(data)

    def _resize(self, key, cols, rows, viewer_id=None):
        if viewer_id is None:
            session = self._sessions.get(key)
            if session is None:
                return None
            session.size.assume(cols, rows)
        else:
            # A carried terminal still names the run it attached to: its
            # own id finds the run that holds it now.
            session = self._holding(viewer_id)
            if session is None:
                return None
            session.size.admit(viewer_id, cols, rows, named=True)
        size = session.size.shared() or (int(cols), int(rows))
        self._give(session, size)
        return session.key, size

    def _holding(self, viewer_id):
        return next((session for session in self._sessions.values()
                     if viewer_id in session.viewers), None)

    def _give(self, session, size):
        """Size the child, unless a nudge still owes its restore: the
        restore then puts back this size, so the step is never undone
        before pi has seen it."""
        owed = self._repaints.get(session.key)
        if owed is None:
            session.child.set_winsize(*size)
        else:
            generation, _, _, deadline = owed
            self._repaints[session.key] = (generation, size[0], size[1],
                                           deadline)
        session.size.given(size)

    def _settle(self, session):
        """Give the child the shared size once a viewer came or went."""
        size = session.size.due()
        if size is not None:
            self._give(session, size)

    def _begin_finish(self, key):
        session = self._sessions.get(key)
        if session is None:
            return None
        session.closing = True
        session.deadline = time.monotonic() + self._config.settle_grace
        return session

    def _count(self, key):
        session = self._sessions.get(key)
        return session.viewer_count() if session is not None else 0

    def _drop_viewers(self, key):
        session = self._sessions.get(key)
        if session is None:
            return False
        for viewer_id in list(session.viewers):
            session.drop_viewer(viewer_id)
        return True

    def _carry_viewers(self, source_key, source_generation, target_key,
                       target_generation, cols, rows):
        source = self._sessions.get(source_key)
        target = self._sessions.get(target_key)
        if source is None or target is None or target.closing \
                or target.reap_claim is not None:
            return None
        if source.generation != source_generation \
                or target.generation != target_generation:
            return None
        moved = 0
        for viewer_id in list(source.viewers):
            connection, entry = source.release_viewer(viewer_id)
            target.adopt_viewer(viewer_id, connection, CLEAR_SEQ, entry)
            moved += 1
        if moved:
            source.touch()
            target.touch()
            self._nudge(target, cols, rows)
        return {"moved": moved}

    def _nudge(self, session, cols, rows):
        """Step the child's size so pi repaints, and owe its restore.

        pi redraws only on a real size change, so the viewer would
        otherwise stare at the cleared screen until the child happens to
        print. The restore belongs to the loop, which owns the pause:
        this thread serves every conversation and must not sleep.
        """
        size = session.size.shared() or (int(cols), int(rows))
        session.child.set_winsize(*stepped_size(*size))
        session.size.given(size)
        self._repaints[session.key] = (
            session.generation, size[0], size[1],
            time.monotonic() + self._config.repaint_tick)

    def _restore_repaints(self):
        """Give back every size a nudge stepped away from, once the child
        has had time to see the change."""
        now = time.monotonic()
        for key, (generation, cols, rows, deadline) in list(
                self._repaints.items()):
            if deadline > now:
                continue
            del self._repaints[key]
            session = self._sessions.get(key)
            if session is None or session.generation != generation:
                # The run that was nudged has already gone.
                continue
            session.child.set_winsize(cols, rows)

    def _timeout(self):
        """The nearest repaint restore bounds the wait, so it is never
        late by a whole tick."""
        timeout = self._config.relay_tick
        if self._repaints:
            soonest = min(deadline for _, _, _, deadline
                          in self._repaints.values())
            timeout = min(timeout, max(0.0, soonest - time.monotonic()))
        return timeout

    def _complete(self, key):
        self._repaints.pop(key, None)
        session = self._sessions.pop(key, None)
        if session is None:
            return False
        for viewer_id in list(session.viewers):
            session.drop_viewer(viewer_id)
        session.child.close()
        session.done.set()
        return True

    # -- the loop ----------------------------------------------------------

    def _loop(self):
        while not self._stopping.is_set():
            self._drain()
            self._pump()
        for key in list(self._sessions):
            self._complete(key)

    def _pump(self):
        self._restore_repaints()
        for session in list(self._sessions.values()):
            # A viewer dropped anywhere (EOF, overflow, detach) may free a
            # larger shared size.
            self._settle(session)
        readable = [self._wake_read]
        writable = []
        watched = list(self._sessions.values())
        for session in watched:
            handle = session.child.output_handle()
            if not session.eof and handle is not None and handle >= 0:
                readable.append(handle)
            if session.inbox and handle is not None and handle >= 0:
                writable.append(handle)
            for viewer_id, connection in session.viewers.items():
                readable.append(connection)
                if session.pending.get(viewer_id):
                    writable.append(connection)
        try:
            ready_read, ready_write, _ = select.select(readable, writable, [],
                                                       self._timeout())
        except (OSError, ValueError):
            # One closed descriptor must not stall every conversation.
            self._prune()
            time.sleep(self._config.relay_tick)
            return
        for source in ready_read:
            self._readable(source)
        for source in ready_write:
            self._writable(source)
        for session in watched:
            if not session.closing:
                continue
            drained = session.eof and not any(session.pending.values())
            if drained or time.monotonic() > session.deadline:
                self._complete(session.key)

    def _readable(self, source):
        if source is self._wake_read:
            try:
                self._wake_read.recv(4096)
            except OSError:
                pass
            return
        for session in list(self._sessions.values()):
            if source == session.child.output_handle():
                self._from_child(session)
                return
            for viewer_id, connection in session.viewers.items():
                if source == connection:
                    self._from_viewer(session, viewer_id, connection)
                    return

    def _from_child(self, session):
        data = session.child.read_output(self._config.master_chunk_bytes)
        if not data:
            session.eof = True
            if not session.closing:
                # The child stopped writing: drain what it wrote, then let
                # the viewers go.
                session.closing = True
                session.deadline = time.monotonic() + \
                    self._config.settle_grace
            return
        session.broadcast(data)
        for viewer_id in list(session.viewers):
            self._flush(session, viewer_id)

    def _from_viewer(self, session, viewer_id, connection):
        try:
            data = connection.recv(self._config.master_chunk_bytes)
        except (BlockingIOError, InterruptedError):
            return
        except OSError:
            data = b""
        if not data:
            session.drop_viewer(viewer_id)
            return
        session.feed(data)
        self._flush_input(session)

    def _writable(self, source):
        for session in list(self._sessions.values()):
            if source == session.child.output_handle():
                self._flush_input(session)
                return
            for viewer_id, connection in session.viewers.items():
                if source == connection:
                    self._flush(session, viewer_id)
                    return

    def _flush_input(self, session):
        if not session.inbox:
            return
        written = session.child.write_input(session.inbox)
        if not written:
            return
        del session.inbox[:written]

    def _flush(self, session, viewer_id):
        pending = session.pending.get(viewer_id)
        connection = session.viewers.get(viewer_id)
        if not pending or connection is None:
            return
        try:
            sent = connection.send(pending)
        except (BlockingIOError, InterruptedError):
            return
        except OSError:
            session.drop_viewer(viewer_id)
            return
        del pending[:sent]

    # -- helpers -----------------------------------------------------------

    def _prune(self):
        """Drop the conversations and viewers whose descriptor is gone."""
        for session in list(self._sessions.values()):
            if not _output_valid(session.child):
                self._complete(session.key)
                continue
            for viewer_id, connection in list(session.viewers.items()):
                if connection.fileno() < 0:
                    session.drop_viewer(viewer_id)

    def _close_wake(self):
        for wake in (self._wake_read, self._wake_write):
            if wake is not None:
                try:
                    wake.close()
                except OSError:
                    pass
        self._wake_read = self._wake_write = None


def _close(connection):
    try:
        connection.close()
    except OSError:
        pass


def _output_valid(child):
    """Whether the child's output endpoint is still open.

    The child answers for its own endpoint: what a handle means differs by
    backend - a CRT descriptor on POSIX, a Winsock value under ConPTY - and
    an fstat on the latter reports a healthy socket as a dead descriptor.
    """
    valid = getattr(child, "output_valid", None)
    if valid is not None:
        return bool(valid())
    handle = child.output_handle()
    if handle is None or handle < 0:
        return False
    try:
        os.fstat(handle)
    except OSError:
        return False
    return True
