"""Spawn, supervise and reap hosted sessions; the only owner of a child."""

import os
import signal
import threading
import time

import pi_platform

from ..wire import SPAWN_FAILED
from .error import SessionError
from .identity import ProcessIdentity


class SessionRunner:
    """A child is recorded before it execs and sealed after it is reaped."""

    def __init__(self, store, relay, config, backend, owner,
                 state_root=None):
        self._store = store
        self._relay = relay
        self._config = config
        self._backend = backend
        self._owner = dict(owner)
        # The daemon's own state root, in the form it resolved, so a
        # hosted session reads the same directory the service writes
        # instead of re-deriving a possibly relative path from its cwd.
        self._state_root = state_root or config.state_dir
        self._lock = threading.RLock()
        self._children = {}
        self._threads = {}
        self._closed = False

    def start(self, name, dir_, argv, cols, rows, env=None, env_once=None,
              file=None, durable_argv=None):
        """Reserve the name, spawn, record, register with the relay, exec.

        It returns the reservation itself, not a view: a caller that must
        end or move what it started needs this run's id and generation,
        and re-reading the name could hand it a successor's.
        """
        # The record keeps the durable command only: a one-shot argument
        # (a handover's message) is what this launch carries, not what a
        # later revive may replay.
        durable = list(durable_argv or argv)
        # The identity this run will present to comms is decided once, here,
        # and recorded with the run so a mailbox sweep can see it.
        comms_agent_id = (env_once or {}).get(
            "PI_COMMS_AGENT_ID") or name
        with self._lock:
            if self._closed:
                raise SessionError(SPAWN_FAILED)
            record, created = self._store.reserve(
                name, dir_, durable, cols, rows, env,
                file or self._store.file_of(name), durable, self._owner,
                comms_agent_id=comms_agent_id)
            if not created:
                return record, False
            environment = self._environment(name, record, env_once)
        try:
            child = self._backend.spawn(argv, dir_, environment, cols, rows)
        except (OSError, ValueError) as exc:
            self._store.discard(record.id)
            raise SessionError(SPAWN_FAILED) from exc
        with self._lock:
            self._children[record.id] = child
        try:
            identity = ProcessIdentity.current(child.pid)
            child.identity = identity
            self._store.mark_started(record.id, child.pid, identity)
            # The queue runs in order, so a registration that timed out is
            # still ahead of the close that `_abandon` queues behind it;
            # the relay is the only owner that closes the child's I/O, and
            # this runner stays the only owner of its process lifetime.
            self._relay.register(record.id, record.generation, child)
            child.release()
        except (OSError, LookupError, TimeoutError) as exc:
            self._abandon(record.id, child)
            raise SessionError(SPAWN_FAILED) from exc
        watcher = threading.Thread(target=self._watch,
                                   args=(record.id, record.name, child),
                                   name="session-watch", daemon=True)
        with self._lock:
            self._threads[record.id] = watcher
            closed = self._closed
        watcher.start()
        if closed:
            # Shutdown started while this child was being recorded, before
            # the snapshot that names its run.
            self._store.request_stop(record.id, "shutdown")
        if closed or record.desired == "stopped":
            # A stop that landed before the start recorded the child.
            child.terminate()
        return record, True

    def stop(self, name, reason="stop"):
        """Ask one session to end; the watcher seals it."""
        record = self._store.get(name)
        if record is None:
            return {"queued": False, "alive": False, "state": "absent"}
        with self._lock:
            child = self._children.get(record.id)
        if child is None:
            if not record.live():
                return {"queued": False, "alive": False,
                        "state": record.state()}
            if record.phase != "spawning":
                self._store.finish(record.id, reason, None)
                return {"queued": False, "alive": False,
                        "state": record.state()}
            # The reservation exists, the process does not yet: the start
            # that owns it terminates what it spawned and is recorded.
            self._store.request_stop(record.id, reason)
            return {"queued": True, "alive": True, "state": "spawning"}
        self._store.request_stop(record.id, reason)
        child.terminate()
        return {"queued": True, "alive": True, "state": "stopping"}

    def stop_run(self, key, generation, reason="stop"):
        """End exactly the run this caller created, never a successor."""
        if not self._store.stop_run(key, generation, reason):
            return False
        with self._lock:
            child = self._children.get(key)
        if child is not None:
            child.terminate()
        return True

    def send(self, name, data):
        record = self._store.get(name)
        if record is None or not record.live():
            raise SessionError("no-session")
        return self.send_run(record.id, record.generation, data)

    def send_run(self, key, generation, data):
        """Type into exactly the run this caller selected, never its heir.

        The relay holds runs by id, and a name reserves a new id for every
        generation, so the captured pair is what makes the delivery safe:
        re-resolving the name here could hand the bytes to a session that
        took the name while the caller was deciding.
        """
        name = self._store.name_of(key)
        record = self._store.get(name) if name else None
        if record is None or record.id != key \
                or record.generation != generation or not record.live():
            raise SessionError("write-failed")
        if not self._relay.input(key, data):
            # Queued nowhere: the relay no longer holds this run, so the
            # caller must not report bytes it never handed to a child.
            raise SessionError("write-failed")
        return len(data)

    def resize(self, name, cols, rows, viewer=None):
        record = self._store.get(name)
        if record is None or not record.live():
            raise SessionError("no-session")
        held = self._relay.resize(record.id, cols, rows, viewer)
        if held is not None and held[0] == record.id:
            # The record keeps the size its child was given: a carry or a
            # spawn from it starts at what every terminal can show.
            with self._lock:
                record.cols, record.rows = held[1]

    def running(self, key):
        with self._lock:
            return key in self._children

    def begin_shutdown(self, mode="shutdown"):
        """Stop or preserve children; the mode names the run's ending."""
        reason = "restart" if mode == "reboot" else "shutdown"
        with self._lock:
            self._closed = True
            children = dict(self._children)
            records = {record.id: record for record in self._store.live()}
        for key, child in children.items():
            record = records.get(key)
            if record is None:
                continue
            self._store.request_stop(key, reason)
            if mode == "reboot":
                record.desired = "running"
                self._store.save()
            child.terminate()

    def shutdown_wait(self):
        with self._lock:
            watchers = list(self._threads.values())
        deadline = time.monotonic() + self._config.stop_grace
        for watcher in watchers:
            remaining = max(0.0, deadline - time.monotonic())
            watcher.join(remaining)

    def recover(self):
        """Seal what the last instance left, but only what is really gone."""
        instance = self._owner.get("instance")
        skip, reclaim = [], []
        for record in self._store.live():
            if record.owner.get("instance") == instance:
                continue
            identity = ProcessIdentity.from_dict(record.child.get("identity"))
            pid = record.pid()
            if pid <= 0:
                continue
            verdict = ProcessIdentity.current(pid).classify(identity)
            if verdict == ProcessIdentity.SAME:
                # The identity travels with the reclaim: what this seals
                # must be the process the record names, not whatever the
                # PID answers with later.
                reclaim.append((record.id, pid, identity))
            elif verdict == ProcessIdentity.UNKNOWN:
                # The PID cannot be proven gone: leave the run open rather
                # than invent a death the evidence does not support.
                skip.append(record.id)
        for run_id, pid, expected in reclaim:
            if not _end_group(pid, expected, self._config.cancel_grace):
                # A process that outlived the bound, or a PID a stranger now
                # holds, is not a run this instance may seal.
                skip.append(run_id)
        return self._store.recover(instance, skip=skip)

    # -- internals ---------------------------------------------------------

    def _watch(self, key, name, child):
        try:
            try:
                returncode = child.wait()
            except Exception:
                returncode = None
            try:
                self._relay.finish(key)
            except Exception:
                pass
            self._store.finish(key, self._reason(key), returncode)
        finally:
            try:
                self._relay.close(key)
            except Exception:
                pass
            _dispose(child)
            with self._lock:
                self._children.pop(key, None)
                self._threads.pop(key, None)

    def _reason(self, key):
        recorded = self._store.stop_reason(key)
        if recorded in ("stop", "shutdown", "restart", "purge", "reap"):
            return recorded
        record = self._store.get(self._store.name_of(key))
        if record is not None and record.desired == "stopped":
            return "stop"
        return "exit"

    def _abandon(self, key, child):
        with self._lock:
            self._children.pop(key, None)
            self._threads.pop(key, None)
        try:
            child.terminate(grace=0.2)
        except Exception:
            pass
        self._relay.close(key)
        _dispose(child)
        self._store.discard(key)

    def _environment(self, name, record, env_once):
        # The durable environment a caller passed, then the one-shot
        # additions, then the hosted identity: a caller's environment must
        # not be able to name the session its child is not, because the
        # tools read that name to refuse a stop that would end the caller.
        environment = dict(os.environ)
        environment.update(record.env)
        if env_once:
            environment.update(env_once)
        environment["PI_HOSTED"] = "1"
        environment["PI_HOSTED_SESSION"] = name
        # The comms identity: the one the launch bound, else the name this
        # session is hosted under. The comms tools and the operator CLI both
        # read it, so a session that cannot name itself can neither send nor
        # read mail. A durable or caller value never renames it, for the same
        # reason it may not rename the hosted session.
        environment["PI_COMMS_AGENT_ID"] = (
            record.comms_agent_id or (env_once or {}).get(
                "PI_COMMS_AGENT_ID") or name)
        # Last, never overlaid: the session's extension reads this to find
        # the reload and reap signals, so it must be the root this daemon
        # holds the instance lock for, not whatever a caller remembered.
        if self._state_root:
            environment["PI_DAEMON_STATE_DIR"] = self._state_root
        # The run this child is, so it answers only its own signals: a
        # successor that takes the name has a different id and
        # generation, and must never act on the previous run's request.
        environment["PI_DAEMON_RUN_ID"] = record.id
        environment["PI_DAEMON_RUN_GENERATION"] = record.generation
        return environment


def _dispose(child):
    """Release a child's I/O, then the process handle its waiter owned."""
    try:
        child.close()
    finally:
        release = getattr(child, "close_process", None)
        if release is not None:
            release()


def _end_group(pid, expected, grace):
    """End a tree this instance did not father, only while it is the recorded one.

    `expected` is the identity the record carried: a process that vanished
    between the record's check and this call must not be replaced by
    whatever the PID names now, so an identity that is neither the same nor
    proven gone ends the attempt without a signal. Returns True when the
    recorded process is proven gone, False when it outlived the bound or its
    PID now names a stranger.
    """
    control = pi_platform.ProcessControl()
    for number in (signal.SIGTERM,
                   getattr(signal, "SIGKILL", signal.SIGTERM)):
        verdict = ProcessIdentity.current(pid).classify(expected)
        if verdict == ProcessIdentity.GONE:
            return True
        if verdict != ProcessIdentity.SAME:
            return False
        control.signal_tree(pid, number)
        deadline = time.monotonic() + grace
        while time.monotonic() < deadline:
            verdict = ProcessIdentity.current(pid).classify(expected)
            if verdict == ProcessIdentity.GONE:
                return True
            if verdict != ProcessIdentity.SAME:
                return False
            time.sleep(0.02)
    return ProcessIdentity.current(pid).classify(expected) == \
        ProcessIdentity.GONE
