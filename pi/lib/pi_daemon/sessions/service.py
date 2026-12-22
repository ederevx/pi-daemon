"""The sessions domain's surface: one method per published operation."""

import os
import stat
import threading
import time
import uuid

from ..wire import NO_SESSION
from .error import SessionError
from .identity import ProcessIdentity

PROJECTED = ("state", "run", "seq", "opened", "changed", "ended", "history",
             "file", "child_pid", "open")
STATES = ("busy", "idle", "waiting")
# Only an idle publish names why it is idle: a fresh runtime, a reload inside
# the process, or a run that really settled. The last one completes a run.
ORIGINS = ("startup", "reload", "settled")
# The command a pi older than the reload watcher still understands.
FALLBACK = "/reload\r"


def _reloadable(record):
    """A hosted pi that announced a conversation file reloads in place.

    A `--no-session` run has no TUI to reload, and a `start`ed session's
    live argv carries no conversation, so the announced file is the
    reliable marker of an interactive session.
    """
    return bool(record.file) and "--no-session" not in record.argv


class SessionService:
    """Operations speak names; the runner owns processes and the relay owns IO."""

    def __init__(self, store, runner, relay, config, carry=None,
                 handover=None, reload=None, reaper=None):
        self._store = store
        self._runner = runner
        self._relay = relay
        self._config = config
        self._carry = carry
        self._handover = handover
        self._reload = reload
        self._reaper = reaper
        # One round at a time: two rounds would overwrite each other's
        # request and neither absence nor a token could tell them apart.
        self._reload_lock = threading.Lock()
        # A conversation is hosted once: two opens must not mint two runs.
        self._open_lock = threading.Lock()

    # -- hosting -----------------------------------------------------------

    def start(self, name, dir_, argv, cols, rows, env=None, env_once=None):
        record, created = self._runner.start(name, dir_, argv, cols, rows,
                                             env, env_once)
        return {"name": record.name, "created": created,
                "session": record.view()}

    def sessions(self, include_stopped=False):
        views = self._store.snapshot(include_stopped)
        for view in views:
            clients = self._relay.viewer_count(view["name"] and
                                               self._key(view["name"]))
            view["clients"] = clients
            view["attached"] = bool(clients)
            if include_stopped:
                view["fileExists"] = bool(view["file"]) \
                    and os.path.isfile(view["file"])
        return views

    def stopped_count(self):
        """How many stopped records a live-only listing leaves out."""
        return self._store.stopped_count()

    def which(self, file):
        holders = self._holders(file)
        return {"name": holders[0][0] if holders else None}

    def whichall(self, file):
        return [{"name": name, "state": state}
                for name, state in self._holders(file)]

    def live_files(self):
        return self._store.live_files()

    def held_identities(self, env_key):
        """The identities live runs hold, for the caller that names them."""
        return self._store.held_identities(env_key)

    def held_files(self):
        return self._store.held_files()

    def recorded_file(self, name):
        canonical = self._store.resolve(name)
        return self._store.file_of(canonical) if canonical else None

    def recorded(self, name):
        """What a name that is not live left behind, for an honest revive."""
        canonical = self._store.resolve(name)
        if canonical is None:
            return None
        record = self._store.get(canonical)
        return {"name": canonical, "dir": record.dir if record else None,
                "file": self._store.file_of(canonical)}

    def holders(self, file):
        """Live runs holding one conversation, busiest viewers first."""
        return self._holders(file)

    def revivable(self, file):
        """The stopped name a conversation can be hosted under, if any."""
        return self._store.stopped_holder(file)

    def inspect(self, name):
        """Whether one name runs, and whether its conversation survives.

        Absence is claimed only from a coherent look at the store: a sealed
        run under a canonical name whose recorded conversation is gone and
        which no live path claims. An unconfirmed record, an unsealed run, an
        unreadable or unclassifiable path, and a store that changed while the
        path was classified are all unknown rather than absent.
        """
        first = self._store.inspect_snapshot(name)
        if first is None:
            return {"name": name, "run": "unknown", "conversation": "unknown"}
        canonical = first["name"]
        run = "live" if first["live"] else "inactive"
        if not first["live"] and not first["sealed"]:
            return {"name": canonical, "run": "unknown", "conversation": "unknown"}
        path = first["path"]
        if not path:
            return {"name": canonical, "run": run, "conversation": "unknown"}
        if first["pendingSelection"]:
            return {"name": canonical, "run": run, "conversation": "unknown"}
        seen = self._path_state(path, first["holders"])
        if seen == "unknown":
            return {"name": canonical, "run": run, "conversation": "unknown"}
        if seen == "present":
            return {"name": canonical, "run": run, "conversation": "present"}
        if not self._unchanged(first, self._store.inspect_snapshot(canonical)):
            return {"name": canonical, "run": "unknown", "conversation": "unknown"}
        return {"name": canonical, "run": run, "conversation": "absent"}

    @staticmethod
    def _path_state(path, holders):
        """Whether a recorded path exists, is gone, or cannot be told."""
        try:
            mode = os.stat(path).st_mode
        except FileNotFoundError:
            held = {os.path.realpath(one) for one in holders}
            return "present" if os.path.realpath(path) in held else "missing"
        except OSError:
            return "unknown"
        return "present" if stat.S_ISREG(mode) else "unknown"

    @staticmethod
    def _unchanged(first, second):
        """Whether the store said the same thing about the run afterwards."""
        if second is None:
            return False
        return all(first[field] == second[field] for field in
                   ("runId", "live", "phase", "sealed", "path", "holders",
                    "pendingSelection"))

    def attach_plan(self, name, cols, rows):
        """Resolve an attach without taking the socket yet."""
        record = self._record(name, live=True)
        handoff = self.handoff_target(record.name)
        if handoff is not None:
            # The plan carries the source's own state beside the handoff so
            # a client that follows the target still learns what it leaves.
            return {"name": record.name, "state": record.state(),
                    "handoff": handoff}
        identity = ProcessIdentity.from_dict(record.child.get("identity"))
        if record.pid() <= 0 or ProcessIdentity.current(record.pid()) \
                .classify(identity) == ProcessIdentity.GONE:
            raise SessionError(NO_SESSION)
        return {
            "name": record.name,
            "key": record.id,
            "generation": record.generation,
            "file": record.file,
            "state": record.state(),
            "clients": self._relay.viewer_count(record.id) + 1,
            "cols": cols,
            "rows": rows,
            "repaint": _reloadable(record),
            "viewer": uuid.uuid4().hex,
            "handoff": None,
        }

    def attach_now(self, plan, connection, initial=b""):
        # A repainting attach clears the screen and nudges the child's size
        # instead of replaying output this terminal never had; either way
        # the terminal's size joins the run in the same step.
        attached = self._relay.attach(plan["key"], plan["generation"],
                                      connection, initial,
                                      (plan["cols"], plan["rows"]),
                                      plan["repaint"], plan["viewer"])
        if not attached:
            # The run ended or was replaced between the plan and the upgrade;
            # the relay closed the socket and no client may be counted.
            return False
        self._store.set_clients(plan["name"],
                                self._relay.viewer_count(plan["key"]))
        return True

    def carry(self, name, to=None, argv=None):
        """/new without termination: move the viewers to a new conversation
        and leave this one running headless."""
        return self._carry.carry(name, to, argv)

    def handover(self, dir_, file):
        """Where a conversation an exiting pi leaves behind would be hosted.

        The target is decided once, here: the name the client is promised
        is the name the exit hosts, whatever the table does meanwhile.
        """
        target = self._handover.target(dir_, file)
        if self._handover.taken(target, dir_):
            return {"target": target, "verdict": "hosted:" + target,
                    "hosted": True}
        return {"target": target, "verdict": "target:" + target,
                "hosted": False}

    def host_handover(self, target, dir_, file, message=None):
        return self._handover.host(target, dir_, file, message)

    def detach(self, name):
        record = self._record(name)
        self._relay.drop_viewers(record.id)
        self._store.set_clients(record.name, 0)
        return {"name": record.name, "detached": True}

    def stop(self, name):
        record = self._record(name)
        return {"name": record.name, **self._runner.stop(record.name)}

    def input(self, name, text):
        record = self._record(name)
        written = self._runner.send(record.name, text.encode("utf-8"))
        return {"name": record.name, "bytes": written}

    def input_run(self, snapshot, text):
        """Type into the run a caller observed, never the name's heir."""
        written = self._runner.send_run(snapshot["key"],
                                       snapshot["generation"],
                                       text.encode("utf-8"))
        return {"name": snapshot["name"], "bytes": written}

    def open(self, file, dir_=None, cols=None, rows=None):
        """Reach a conversation by its file: its live run, or one hosting it.

        Idempotent per conversation: a file another run already holds is
        answered with that run, never hosted a second time.
        """
        with self._open_lock:
            holders = self._holders(file)
            if holders:
                record = self._store.get(holders[0][0])
                return {"status": "live", "name": record.name,
                        "state": record.state(), "dir": record.dir,
                        "file": file, "created": False}
            record, created = self._carry.open_host(file, dir_, cols, rows)
            return {"status": "hosted", "name": record.name,
                    "state": record.state(), "dir": record.dir,
                    "file": file, "created": created}

    def key(self, name):
        """The relay key one name resolves to, live or not."""
        return self._key(self._store.resolve(name))

    def resize(self, name, cols, rows, viewer=None):
        record = self._record(name)
        self._runner.resize(record.name, cols, rows, viewer)
        return {"name": record.name, "cols": cols, "rows": rows}

    # -- run state ---------------------------------------------------------

    def state(self, name, state, seq=None, pid=None, aborted=None,
              turn=None, origin=None, activity=None, activity_present=False,
              activity_base=None):
        if state not in STATES:
            raise ValueError("an unknown run state")
        if pid is not None and pid <= 0:
            raise ValueError("a pid must be positive")
        if origin is not None and (state != "idle" or origin not in ORIGINS):
            raise ValueError("an unknown idle origin")
        if aborted is True and (state != "idle" or
                                origin not in (None, "settled")):
            raise ValueError("an abort describes a settled idle state")
        record = self._record(name, live=True)
        accepted = self._store.publish(record.name, state, seq=seq, pid=pid,
                                       aborted=aborted, turn=turn,
                                       origin=origin, now=time.time(),
                                       activity=activity,
                                       activity_present=activity_present,
                                       activity_base=activity_base)
        # The receipt names the activity contract this daemon speaks: a
        # publisher enables samples only for a daemon that answers it.
        return {"name": record.name, "accepted": accepted,
                "activityVersion": 1}

    def run_state(self, name):
        canonical = self._store.resolve(name)
        if canonical is None:
            raise SessionError(NO_SESSION)
        state = self._store.run_state(canonical)
        if state is None:
            raise SessionError(NO_SESSION)
        record = self._store.get(canonical)
        projection = {field: state.get(field) for field in PROJECTED}
        projection["name"] = canonical
        return {
            "name": canonical,
            "record": projection,
            "hosted": bool(record is not None and record.live()),
        }

    def wait_snapshot(self, name):
        """One generation's run evidence, or None when the name holds none."""
        return self._store.wait_snapshot(name)

    def set_change_listener(self, listener):
        """Install the one callback a run-state change wakes waits through."""
        self._store.set_change_listener(listener)
        return self

    # -- conversations -----------------------------------------------------

    def announce(self, name, file, takeover=False):
        """Bind a name to its conversation, resolving duplicate holders."""
        record = self._record(name, live=True)
        self._store.announce(record.name, file)
        others = [holder for holder in self._holders(file)
                  if holder[0] != record.name]
        if not takeover or not others:
            return self._announced(record.name, None, [], others)
        primary, primary_state = others[0]
        mine = self._relay.viewer_count(record.id)
        theirs = self._relay.viewer_count(self._key(primary))
        if mine > theirs:
            self._store.set_handoff(primary, record.name, file)
            self._relay.drop_viewers(self._key(primary))
            self._store.set_clients(primary, 0)
            remaining = others[1:]
            return self._announced(record.name, None, [primary], remaining)
        self._store.set_handoff(record.name, primary, file)
        self._relay.carry_viewers(
            record.id, record.generation, self._key(primary),
            self._generation(primary), record.cols, record.rows)
        self._store.set_clients(primary,
                                self._relay.viewer_count(self._key(primary)))
        self._store.set_clients(record.name, 0)
        return self._announced(record.name, {"name": primary,
                                            "state": primary_state},
                               [], others[1:])

    def handoff_target(self, name):
        """The live destination this name handed its viewers to, if any.

        A handoff is made for one conversation, so it stores the file it was
        made for and is followed only while the destination still holds that
        same file. A destination rebound to another conversation, or an entry
        written before handoffs recorded their file, cannot be checked; it is
        cleared instead of followed, because a refused handoff costs a
        refusal while a wrong one moves the viewer's terminal into a
        conversation they never asked for.
        """
        if not name:
            return None
        canonical = self._store.resolve(name)
        if canonical is None:
            return None
        handoff = self._store.handoff(canonical)
        if handoff is None:
            return None
        file = handoff.get("file")
        target = self._store.resolve(handoff.get("name"))
        live = self._store.get(target) if target else None
        if not file or live is None or live.phase != "running" \
                or live.file != file:
            self._store.clear_handoff(canonical)
            return None
        return {"name": live.name, "state": live.state()}

    def resume(self, name, file):
        """Point a conversation's viewers at its live holder, or host it."""
        record = self._record(name)
        if record.live() and record.file == file:
            return {"name": record.name, "state": record.state()}
        holders = [holder for holder in self._holders(file)
                   if holder[0] != record.name]
        if not holders:
            return self._carry.resume(record.name, file)
        target, target_state = holders[0]
        self._store.set_handoff(record.name, target, file)
        if self._relay.carry_viewers(
                record.id, record.generation, self._key(target),
                self._generation(target), record.cols,
                record.rows) is None:
            # The holder went between the lookup and the move: a handoff
            # nothing followed is not kept.
            self._store.clear_handoff(record.name)
            raise SessionError(NO_SESSION)
        self._store.set_clients(record.name, 0)
        self._store.set_clients(target, self._relay.viewer_count(
            self._key(target)))
        return {"name": target, "state": target_state}

    # -- maintenance -------------------------------------------------------

    def purge(self):
        """Stop every idle session nobody is attached to."""
        purged = []
        for record in self._store.live():
            if record.state() != "idle":
                continue
            if self._relay.viewer_count(record.id) > 0:
                continue
            self._runner.stop(record.name)
            purged.append(record.name)
        return purged

    def prune_records(self, files):
        """Drop the stopped records whose conversation is now gone."""
        return self._store.prune_records(files)

    def collect_unheld(self, files, remove):
        """Remove the conversations no live run can use, under one lock."""
        return self._store.collect_unheld(files, remove)

    def acknowledge_reap(self, name, request_id, run=None, generation=None,
                        release=False, empty=False):
        """Answer one reap offer: consume it, or hand its claim back."""
        if self._reaper is None:
            return {"acknowledged": False}
        record = self._record(name)
        if release:
            return {"name": record.name,
                    "released": self._reaper.release(record.name,
                                                     request_id, run,
                                                     generation)}
        return {"name": record.name,
                **self._reaper.acknowledge(record.name, request_id, run,
                                           generation, empty=empty)}

    def reload(self, names=None):
        """Ask hosted sessions to reload their resources in place, once.

        One round, no memory: a session that is mid-turn or parked on a
        blocking daemon wait has its turn open, so pi would deny the
        reload - it is reported as skipped and nothing retries it here.
        Only sessions that already exist are touched; nothing is started,
        respawned or revived, so a broken update cannot become a spawn
        storm. The extension deletes its signal to accept; a session that
        has not acknowledged by then gets "/reload" typed into its PTY
        instead, but only if it is still the same live, idle run.
        """
        if self._reload is None:
            raise SessionError(NO_SESSION)
        with self._reload_lock:
            return self._round(names)

    def _round(self, names):
        targets, skipped = [], []
        live = {record.name: record for record in self._store.live()}
        for record in live.values():
            if names is not None and record.name not in names:
                continue
            if not _reloadable(record):
                skipped.append({"id": record.name, "reason": "not-reloadable"})
                continue
            if record.state() != "idle":
                skipped.append({"id": record.name, "reason": "not-idle"})
                continue
            targets.append((record.id, record.generation, record.name))
        if names is not None:
            # A requested name that is not live is answered, not dropped:
            # silence would read as a reload that happened.
            for name in names:
                if name not in live:
                    skipped.append({"id": name, "reason": "unknown"})
        # One round name per session: a later round writes its own file,
        # so nothing this round does can touch a request it did not write.
        tokens = {name: self._reload.token()
                  for _key, _generation, name in targets}
        pending = []
        for key, generation, name in targets:
            if self._reload.signal(name, tokens[name], key, generation):
                pending.append((key, generation, name))
            else:
                skipped.append({"id": name, "reason": "write-failed"})
        consumed = set(self._reload.await_consumed(
            [name for _key, _generation, name in pending], tokens))
        reloaded = [name for _key, _generation, name in pending
                    if name in consumed]
        for key, generation, name in pending:
            if name in consumed:
                continue
            try:
                claimed = self._reload.claim(name, tokens[name])
            except OSError:
                skipped.append({"id": name, "reason": "write-failed"})
                continue
            if not claimed:
                # The extension consumed the request while this round was
                # deciding: the reload it queued is the acknowledgement.
                reloaded.append(name)
                continue
            record = self._store.get(name)
            if record is None or record.id != key \
                    or not record.live() \
                    or record.generation != generation \
                    or record.state() != "idle":
                skipped.append({"id": name, "reason": "not-idle"})
                continue
            try:
                # The captured identity, never the name again: a successor
                # that took the name must not receive this run's fallback.
                self._runner.send_run(key, generation,
                                      FALLBACK.encode("utf-8"))
            except (SessionError, OSError, TimeoutError):
                skipped.append({"id": name, "reason": "write-failed"})
            else:
                reloaded.append(name)
        deferred = any(entry["reason"] == "not-idle" for entry in skipped)
        return {"reloaded": reloaded, "skipped": skipped,
                "deferred": deferred}

    def begin_shutdown(self, mode):
        self._runner.begin_shutdown(mode)

    def stop_all(self):
        self._runner.shutdown_wait()

    # -- internals ---------------------------------------------------------

    def _record(self, name, live=False):
        canonical = self._store.resolve(name)
        record = self._store.get(canonical) if canonical else None
        if record is None or (live and not record.live()):
            raise SessionError(NO_SESSION)
        return record

    def _holders(self, file):
        """Live holders of a conversation, the busiest viewer count first."""
        holders = self._store.holders(file)
        return sorted(holders,
                      key=lambda holder: -self._relay.viewer_count(
                          self._key(holder[0])))

    def _key(self, name):
        record = self._store.get(name)
        return record.id if record is not None else None

    def _generation(self, name):
        record = self._store.get(name)
        return record.generation if record is not None else None

    def _announced(self, name, handoff, taken, remaining):
        return {
            "name": name,
            "handoff": handoff,
            "tookOver": list(taken),
            "alsoLive": [{"name": other, "state": state}
                         for other, state in remaining if other != name],
        }
