"""Durable session names, generations and run outcomes: one owner."""

import json
import os
import stat as statlib
import threading
import time
import uuid

from contextlib import contextmanager

from ..atomic_state_file import AtomicStateFile
from .error import SessionError
from .model import SessionRecord, alternate_name
from .run_outcome import RunOutcome

LIVE = ("spawning", "running", "reviving")


class SessionStore:
    """Names and run records are durable; processes belong to the runner."""

    def __init__(self, path, run_state_dir, config):
        self._file = AtomicStateFile(path, config.file_mode,
                                     config.write_retries,
                                     config.write_retry_delay)
        self._run_dir = run_state_dir
        self._config = config
        self._lock = threading.RLock()
        self._sessions = {}
        self._files = {}
        self._run_keys = {}
        self._run_states = {}
        self._handoffs = {}
        self._displaced = {}
        self._change_listener = None

    # -- loading and saving ------------------------------------------------

    def load(self):
        with self._lock:
            document = self._read_document()
            self._sessions = {}
            self._displaced = {}
            self._files = dict(document.get("files") or {})
            self._handoffs = dict(document.get("handoffs") or {})
            self._run_keys = dict(document.get("run_keys") or {})
            for name, data in (document.get("sessions") or {}).items():
                record = SessionRecord.from_dict(data)
                record.name = name
                self._sessions[name] = record
            return self

    def save(self):
        with self._lock:
            self._write_document()

    def _read_document(self):
        text = self._file.read()
        if not text:
            return {}
        try:
            document = json.loads(text)
        except ValueError:
            raise ValueError("the session registry is unreadable") from None
        if not isinstance(document, dict) or document.get("version") != 1:
            raise ValueError("the session registry has an unknown version")
        return document

    def _write_document(self):
        self._file.write_dict({
            "version": 1,
            "sessions": {name: record.to_dict()
                         for name, record in self._sessions.items()},
            "files": dict(self._files),
            "handoffs": dict(self._handoffs),
            "run_keys": dict(self._run_keys),
        })

    # -- names -------------------------------------------------------------

    def get(self, name):
        with self._lock:
            return self._sessions.get(name)

    def resolve(self, name):
        """The stored spelling for a name: exact, then the pi- variant."""
        with self._lock:
            return self._resolve_locked(name)

    def _resolve_locked(self, name):
        if name in self._sessions:
            return name
        alternate = alternate_name(name)
        if alternate in self._sessions:
            return alternate
        return None

    def live(self):
        with self._lock:
            return [record for record in self._sessions.values()
                    if record.live()]

    @contextmanager
    def held_identities(self, env_key):
        """The identities live runs present under `env_key`, under the lock.

        The lock is held across the caller's decision so a run cannot become
        live between the look and the delete it would authorise. What the
        key means belongs to the caller; this domain only carries it.
        """
        with self._lock:
            held = set()
            for record in self._sessions.values():
                if not record.live():
                    continue
                held.add(record.name)
                if record.comms_agent_id:
                    held.add(record.comms_agent_id)
                presented = (record.env or {}).get(env_key)
                if isinstance(presented, str) and presented:
                    held.add(presented)
            yield frozenset(held)

    def snapshot(self, include_stopped=False):
        with self._lock:
            views = []
            for record in self._sessions.values():
                if not include_stopped and not record.live():
                    continue
                view = record.view()
                if not record.live():
                    # A stopped row carries the seal its run earned, so a
                    # caller can tell a clean ending from an unfinished
                    # one without reading the run state itself.
                    state = self._run_states.get(record.id) \
                        or self._run_state_for(record.id) or {}
                    view["ended"] = state.get("ended")
                views.append(view)
            return views

    def stopped_count(self):
        """How many records a stopped-session listing would add."""
        with self._lock:
            return sum(1 for record in self._sessions.values()
                       if not record.live())

    def live_files(self):
        """Conversation files a live hosted session backs: the announced
        file plus any `--session` argument, so a session spawned straight
        onto a conversation is protected before it announces, and a
        conversation whose session ended is swept again."""
        with self._lock:
            return self._live_files_locked()

    def _live_files_locked(self):
        files = set()
        for record in self._sessions.values():
            if not record.live():
                continue
            if record.file:
                files.add(record.file)
            named = _named_file(record.argv, record.dir)
            if named:
                files.add(named)
        return files

    def held_files(self):
        """Files deletion must leave alone: the live ones, plus those of an
        exited run nothing has proven over."""
        with self._lock:
            return self._held_files_locked()

    def _held_files_locked(self):
        files = self._live_files_locked()
        for record in self._sessions.values():
            if record.live() or not self._unsealed_locked(record):
                continue
            for file in (self.file_of(record.name),
                         _named_file(record.argv, record.dir)):
                if file:
                    files.add(file)
        return files

    def _unsealed_locked(self, record):
        """Whether an ended record's run may still be one nothing sealed.

        A run state that cannot be read proves no ending, so it holds too.
        """
        state = self._run_state_for(record.id)
        if state is None:
            return True
        return bool(state.get("open", not state.get("ended")))

    def inspect_snapshot(self, name):
        """One name's run, seal, path and its live paths, in one lock.

        The caller classifies the path outside the lock and compares this
        snapshot with a second one afterwards: a run replaced, ended or
        newly taken in between changes it, so the answer cannot claim an
        absence the store no longer supports.
        """
        with self._lock:
            canonical = self._resolve_locked(name)
            if canonical is None:
                return None
            record = self._sessions.get(canonical)
            if record is None:
                return None
            state = self._run_states.get(record.id)
            if state is None:
                state = self._run_state_for(record.id) or {}
            ended = state.get("ended")
            sealed = isinstance(ended, dict) and bool(ended.get("cause")
                                                      or ended.get("verdict"))
            return {
                "name": canonical,
                "runId": record.id,
                "live": record.live(),
                "phase": record.phase,
                "sealed": sealed,
                "path": record.file or self._files.get(canonical),
                "holders": set(self._live_files_locked()),
                "pendingSelection": self._pending_selection_locked(),
            }

    def collect_unheld(self, files, remove):
        """Run `remove` over the files no run holds, under one lock.

        The holder check and the removal are a single locked step, so a
        reservation published meanwhile keeps its conversation; the caller
        holds the conversation's index lock around this call. A launch that
        resumed by selector has not named its file yet, so nothing is
        collected until it announces: the file it is about to hold is exactly
        the one this check cannot see.
        """
        with self._lock:
            if self._pending_selection_locked():
                return []
            live = {_canonical(file) for file in self._held_files_locked()}
            return list(remove([file for file in files
                                if _canonical(file) not in live]) or ())

    def _pending_selection_locked(self):
        """Whether a live launch has not yet named the file it resumed."""
        return any(record.live() and record.selection_pending
                   for record in self._sessions.values())

    def file_of(self, name):
        with self._lock:
            record = self._sessions.get(name)
            if record is not None and record.file:
                return record.file
            return self._files.get(name)

    def holders(self, file):
        """Live sessions holding one conversation, attached ones first."""
        with self._lock:
            found = [record for record in self._sessions.values()
                     if record.live() and record.file == file]
            found.sort(key=lambda record: -int(record.child.get("clients") or 0))
            return [(record.name, record.state()) for record in found]

    def reap_candidate(self, name):
        """What the reaper needs to decide one run's offer, in one lock.

        A model-idle age only counts once the run has published its state:
        a session that never reported cannot be shown to be idle.
        """
        with self._lock:
            record = self._sessions.get(name)
            if record is None or not record.live():
                return None
            state = self._run_states.get(record.id) or {}
            return {
                "run": record.id,
                "generation": record.generation,
                "phase": record.phase,
                "desired": record.desired,
                "state": record.child.get("state"),
                "published": bool(state.get("announced")),
                "since": state.get("changed"),
                "turn": int(state.get("turn") or 0),
            }

    def _reapable(self, key, generation):
        record = self._by_id(key)
        if record is None or record.generation != generation \
                or not record.live() or record.phase != "running" \
                or record.desired != "running":
            return None
        state = self._run_states.get(key)
        return None if state is None or state.get("stop_reason") \
            not in (None, "reap") else state

    def reap_turn(self, key, generation, turn):
        """Whether this run is inside the turn an offer at `turn` raised.

        An ending already decided is never decided again: a stop that
        landed between the offer and its answer keeps its own reason, and
        a run that is no longer running owns no turn left to end.
        """
        with self._lock:
            return _answering(self._reapable(key, generation), turn)

    def reap_idle(self, key, generation, turn):
        with self._lock:
            state = self._reapable(key, generation)
            return state is not None and state.get("state") == "idle" \
                and int(state.get("turn") or 0) == turn

    def mark_reap(self, key, generation, turn, empty=False):
        """Record a consented reap, only inside the turn it was offered to.

        The session ends through its own clean shutdown; this only names
        why the run ended, so a stop the daemon asked for and a stop the
        daemon forced stay distinguishable. The write lands before memory
        changes, so a failed one names no ending that was never recorded.
        """
        with self._lock:
            fenced = self.reap_idle if empty else self.reap_turn
            if not fenced(key, generation, turn):
                return False
            state = self._run_states[key]
            self._write_run_state(key, dict(state, stop_reason="reap"))
            state["stop_reason"] = "reap"
            return True

    def clear_reap(self, key, generation):
        """Forget a consented ending that never happened."""
        with self._lock:
            record = self._by_id(key)
            state = self._run_states.get(key)
            if record is None or record.generation != generation \
                    or state is None or state.get("stop_reason") != "reap":
                return False
            state.pop("stop_reason", None)
            self._write_run_state(key, state)
            return True

    def stopped_holder(self, file):
        """The stopped name whose conversation this is, its newest run first."""
        with self._lock:
            found = [record for record in self._sessions.values()
                     if not record.live()
                     and self.file_of(record.name) == file]
            found.sort(key=lambda record: -(record.created or 0))
            return found[0].name if found else None

    def announced(self, file):
        with self._lock:
            return [record.name for record in self._sessions.values()
                    if record.live() and record.file == file]

    # -- lifecycle ---------------------------------------------------------

    def reserve(self, name, dir_, argv, cols, rows, env, file, resume_argv,
                owner, now=None, comms_agent_id=None):
        """Reserve a name for a spawn, or replay the live holder.

        A conversation a launch names must still exist while the store is
        locked: a reservation published first keeps it from being removed,
        and one that loses is refused instead of starting on nothing.
        """
        now = time.time() if now is None else now
        with self._lock:
            # A launch that resumes a conversation must find it: the file
            # this name already backs, or the one `--session` names. A
            # reservation published first keeps either from being removed,
            # and one that loses is refused instead of starting on nothing.
            known = self.file_of(name) if name in self._sessions else None
            for target in (known, _named_file(argv, dir_)):
                if target and not os.path.isfile(target):
                    raise SessionError("no-file")
            existing = self._sessions.get(name)
            if existing is not None and existing.live():
                return existing, False
            previous = self._run_state_for(self._run_keys.get(name))
            displaced = (existing, self._run_keys.get(name),
                         self._handoffs.get(name))
            record = SessionRecord(
                id=uuid.uuid4().hex,
                generation=uuid.uuid4().hex,
                name=name,
                dir=dir_,
                argv=list(argv),
                resume_argv=list(resume_argv or argv),
                env=dict(env or {}),
                file=file or (previous or {}).get("file"),
                cols=cols,
                rows=rows,
                desired="running",
                phase="spawning",
                owner=dict(owner),
                child={},
                created=now,
                started=None,
                # The command says whether this generation still has to
                # choose: a reused name may already carry the previous
                # run's file, which is not proof that this one chose it.
                selection_pending=bool(_selects_conversation(argv)
                                       and not _named_file(argv, dir_)),
                # The identity this run presents to comms, kept beside it: a
                # mailbox sweep must not reclaim what a live run answers to.
                comms_agent_id=comms_agent_id,
            )
            self._sessions[name] = record
            self._run_keys[name] = record.id
            # A new generation inherits no redirect a previous run left,
            # and a revive keeps what it displaced until it has started.
            self._displaced[record.id] = displaced
            self._handoffs.pop(name, None)
            self._open_run_state(record, previous, now)
            self._write_document()
        # The name left its former generation as well: a wait bound to that
        # record learns it was replaced.
        self._changed(displaced[1])
        self._changed(record.id)
        return record, True

    def replace_all(self, records, run_states):
        """Replace every name and run record.

        A translated store is not a merge: runs no record names are
        removed, run files land before the registry that names them, and
        the transcript-file index and handoffs start empty.
        """
        with self._lock:
            self._run_states = {key: dict(state)
                                for key, state in run_states.items()}
            os.makedirs(self._run_dir, exist_ok=True)
            for entry in os.listdir(self._run_dir):
                key = entry[:-len(".json")]
                if entry.endswith(".json") and key not in self._run_states:
                    self._remove_run_state(key)
            for key, state in self._run_states.items():
                self._write_run_state(key, state)
            self._sessions = {record.name: record for record in records}
            self._run_keys = {record.name: record.id for record in records}
            self._files = {}
            self._handoffs = {}
            self._write_document()

    def mark_started(self, key, pid, identity, now=None):
        now = time.time() if now is None else now
        with self._lock:
            record = self._by_id(key)
            if record is None or record.phase != "spawning":
                raise LookupError(key)
            record.phase = "running"
            record.started = now
            record.child = {"pid": int(pid), "identity": identity.to_dict(),
                            "clients": 0}
            state = self._run_states.get(key)
            if state is not None:
                state["child_pid"] = int(pid)
                state["changed"] = now
                self._write_run_state(key, state)
            self._write_document()
            # The generation this one replaced kept its history in the new
            # state when it was opened, so its own file can go now instead of
            # outliving every revive under a key nothing reads again. It is
            # dropped last: until both writes above succeeded, a rollback still
            # needs it.
            _previous, displaced_key, _handoff = self._displaced.pop(
                key, (None, None, None))
            if displaced_key is not None:
                self._run_states.pop(displaced_key, None)
                self._remove_run_state(displaced_key)
            return record

    def publish(self, name, state, seq=None, pid=None, aborted=None,
                turn=None, now=None, origin=None, activity=None,
                activity_present=False, activity_base=None):
        """A run-state publish, accepted only for the current generation."""
        now = time.time() if now is None else now
        key = self._publish_locked(name, state, seq, pid, aborted, turn,
                                   origin, now, activity, activity_present,
                                   activity_base)
        if key is not None:
            self._changed(key)
        return key is not None

    def _publish_locked(self, name, state, seq, pid, aborted, turn, origin,
                        now, activity=None, activity_present=False,
                        activity_base=None):
        """Store one publish under the lock, naming the key it landed on.

        A publication is one of two shapes: an ordinary publication of the
        run's state, or a sample of the command it is running, which names
        the ordinary publication it belongs to.
        """
        with self._lock:
            record = self._sessions.get(name)
            if record is None or not record.live():
                return None
            current = self._run_states.get(record.id)
            if current is None:
                return None
            if pid is not None and (int(pid) <= 0 or
                                    int(pid) != record.pid()):
                return None
            if activity_base is not None:
                # A sample names the process it came from in the same way an
                # ordinary publication does: a client that outlived its
                # daemon's record may not describe a successor's command.
                if pid is None:
                    return None
                return self._activity_locked(
                    record, current, state, seq, turn, activity,
                    activity_present, activity_base)
            if seq is not None:
                stamp = int(seq)
                last = int(current.get("seq") or 0)
                if stamp < last:
                    return None
                if stamp == last and current.get("stamped", last > 0):
                    # One published stamp names one state. Only a later model
                    # turn of the same state may repeat it.
                    if not _only_turn(current, state, origin, aborted, turn):
                        return None
                    current["turn"] = int(turn)
                    current["seen"] = now
                    current["changed"] = now
                    record.activity = None
                    record.activity_base = None
                    self._write_run_state(record.id, current)
                    self._write_document()
                    return record.id
            previous = current.get("state")
            new_run = state == "busy" and previous not in ("busy", "waiting")
            new_turn = turn is not None and \
                int(turn) > int(current.get("turn") or 0)
            # A command belongs to the run and turn that reported it: an
            # idle, a new run or a new turn leaves none named.
            if state == "idle" or new_run or new_turn:
                record.activity = None
                record.activity_base = None
            if new_run:
                current["run"] = int(current.get("run") or 0) + 1
                current["aborted"] = False
            # An abort names the run a settled idle finished; a legacy idle
            # without an origin still says it on its own, unless the run it
            # names already has a completion.
            completion = current.get("completion")
            if aborted is True and origin is None and state == "idle" and (
                    not completion or
                    int(completion["run"]) != int(current.get("run") or 0)):
                current["aborted"] = True
            if turn is not None:
                current["turn"] = int(turn)
            # A run is completed only by an idle publish that says the run
            # settled; a startup or reload idle says nothing about the run it
            # interrupted, so it leaves the evidence alone.
            current["origin"] = origin if state == "idle" else None
            if state == "idle" and origin == "settled":
                completed = int(current.get("run") or 0)
                if completed > int(current.get("completedRun") or 0):
                    current["completedRun"] = completed
                    current["aborted"] = bool(aborted)
                    current["completion"] = {
                        "run": completed,
                        "seq": int(seq) if seq is not None else None,
                        "aborted": bool(aborted),
                    }
            current["state"] = state
            current["announced"] = True
            # The ordinary publication a later sample is fenced by. Only a
            # working state names one, and nothing this publication carries
            # may describe a command: a preview without a fence is dropped
            # rather than bound to a run it may not belong to.
            record.activity_base = (
                int(seq) if seq is not None and state in ("busy", "waiting")
                else None)
            if seq is not None:
                current["seq"] = int(seq)
                current["stamped"] = True
            current["seen"] = now
            current["changed"] = now
            self._write_run_state(record.id, current)
            record.child["state"] = state
            self._write_document()
            return record.id

    def _activity_locked(self, record, current, state, seq, turn, activity,
                         activity_present, activity_base):
        """One sampled activity, accepted only inside the run it samples.

        A sample is display, not evidence: it is fenced by the ordinary
        publication it belongs to, so a sample that arrives after the run
        settled or after a new turn began is dropped instead of reopening a
        state the daemon already decided.
        """
        if (not activity_present or seq is None or turn is None or
                record.activity_base != int(activity_base) or
                current.get("state") != state or
                state not in ("busy", "waiting") or
                current.get("ended") or
                int(turn) != int(current.get("turn") or 0) or
                int(seq) <= int(current.get("seq") or 0)):
            return None
        current["seq"] = int(seq)
        current["stamped"] = True
        record.activity = None if activity is None else dict(
            activity, run=int(current.get("run") or 0),
            generation=record.generation)
        # The sequence a wait continues from moved, so it is persisted; the
        # command itself stays live-only and the registry does not change.
        self._write_run_state(record.id, current)
        return record.id

    def announce(self, name, file, argv=None):
        with self._lock:
            record = self._sessions.get(name)
            if record is None or not record.live():
                raise SessionError("no-session")
            record.file = file
            record.selection_pending = False
            if argv:
                record.resume_argv = list(argv)
            self._files[name] = file
            state = self._run_states.get(record.id)
            if state is not None:
                state["file"] = file
                state["changed"] = time.time()
                self._write_run_state(record.id, state)
            self._write_document()

    def set_handoff(self, name, target, file):
        """Record that a name handed its viewers to another for one file.

        The destination conversation is part of the entry: the target keeps
        a name across rebinding, so a handoff that stored only the name could
        later deliver a viewer to whatever conversation that name holds by
        then. What the handoff was made for is what makes it checkable.
        """
        with self._lock:
            if self._sessions.get(name) is None:
                raise SessionError("no-session")
            self._handoffs[name] = {"name": target, "file": file}
            self._write_document()

    def handoff(self, name):
        with self._lock:
            return self._handoffs.get(name)

    def clear_handoff(self, name):
        with self._lock:
            if self._handoffs.pop(name, None) is not None:
                self._write_document()

    def request_stop(self, key, reason="stop"):
        with self._lock:
            record = self._by_id(key)
            if record is None:
                raise SessionError("no-session")
            record.desired = "stopped"
            state = self._run_states.get(key)
            if state is not None:
                state["stop_reason"] = reason
                self._write_run_state(key, state)
            self._write_document()

    def stop_run(self, key, generation, reason="stop"):
        """Record a stop for exactly this run, or refuse a successor.

        The generation check and the stop are one locked step, so a run
        that replaced this one between them is never asked to end.
        """
        with self._lock:
            record = self._by_id(key)
            if record is None or record.generation != generation \
                    or not record.live():
                return False
            record.desired = "stopped"
            state = self._run_states.get(key)
            if state is not None:
                state["stop_reason"] = reason
                self._write_run_state(key, state)
            self._write_document()
            return True

    def stop_reason(self, key):
        with self._lock:
            state = self._run_states.get(key) or {}
            return state.get("stop_reason")

    def set_clients(self, name, clients):
        with self._lock:
            record = self._sessions.get(name)
            if record is None or not record.live():
                return
            record.child["clients"] = int(clients)
            self._write_document()

    def finish(self, key, reason, returncode, now=None):
        """Seal the run and mark the record exited, never deleted."""
        now = time.time() if now is None else now
        with self._lock:
            record = self._by_id(key)
            if record is None:
                return None
            state = self._run_states.get(key) \
                or self._run_state_for(key) or {}
            if record.phase == "exited" or state.get("ended"):
                return state.get("ended")
            state.setdefault("state", "idle")
            state.setdefault("seq", 0)
            verdict = RunOutcome.seal(
                {"aborted": state.get("aborted")}, state.get("state"),
                _announced(state), reason, returncode, now)
            # The verdict is `ended`; history only ever holds past runs, so
            # a reopen can carry the seal forward without repeating it.
            state["ended"] = verdict
            state["open"] = False
            state["changed"] = now
            record.activity = None
            record.activity_base = None
            self._write_run_state(key, state)
            record.phase = "exited"
            record.child = {"state": state.get("state"), "clients": 0}
            record.started = None
            self._write_document()
        self._changed(key)
        return verdict

    def discard(self, key):
        """Drop a reservation that never became a run, and restore what it
        displaced: a revive leaves its stopped record as it found it."""
        with self._lock:
            record = self._by_id(key)
            if record is None:
                return False
            old, old_key, old_handoff = self._displaced.pop(
                key, (None, None, None))
            if old is None:
                self._sessions.pop(record.name, None)
                if self._run_keys.get(record.name) == key:
                    self._run_keys.pop(record.name, None)
            else:
                self._sessions[record.name] = old
                if old_key is not None:
                    self._run_keys[record.name] = old_key
                if old_handoff is not None:
                    self._handoffs[record.name] = old_handoff
            self._run_states.pop(key, None)
            self._remove_run_state(key)
            self._write_document()
        self._changed(key)
        self._changed(old_key)
        return True

    def prune_records(self, files):
        """Drop the stopped records a deletion left naming nothing.

        Only a record whose conversation is provably gone is removed, and
        the batch lands in one registry write.
        """
        gone = set(files)
        removed = []
        with self._lock:
            doomed = [(name, record)
                      for name, record in self._sessions.items()
                      if not record.live()
                      and self.file_of(name) in gone
                      and not os.path.isfile(self.file_of(name))]
            if doomed:
                self._drop_locked(
                    [name for name, _record in doomed],
                    [record.id for _name, record in doomed])
                removed = [record.id for _name, record in doomed]
        for key in removed:
            self._changed(key)
        return len(removed)

    def prune_expired(self, now=None, preserve_file=None):
        """Drop stopped records and closed run states past the store window.

        A stopped record is evidence as well as state: the transcript sweep
        proves a conversation is the daemon's with one, so the newest backing
        of a conversation this store still serves outlives the window until
        that conversation itself is gone. An unsealed run state is protected
        for the same reason a recovery leaves it alone. Returns how many
        records went.
        """
        hours = self._config.gc_idle_hours
        if hours <= 0:
            return 0
        now = time.time() if now is None else now
        cutoff = now - hours * 3600
        with self._lock:
            displaced = self._displaced_ids_locked()
            stopped = [record for record in self._sessions.values()
                       if not record.live()]
            doomed = [record for record in stopped
                      if self._expired_locked(record, cutoff)
                      and record.id not in displaced]
            doomed = _without_last_backing(doomed, stopped, preserve_file)
            if doomed:
                self._drop_locked([record.name for record in doomed],
                                  [record.id for record in doomed])
            self._reclaim_run_files_locked(cutoff)
            removed = [record.id for record in doomed]
        for key in removed:
            self._changed(key)
        return len(removed)

    def _expired_locked(self, record, cutoff):
        # The in-memory run states are empty again after a restart; the run
        # file is the authority on whether it is still open.
        state = self._run_state_for(record.id)
        if state is not None and state.get("open"):
            return False
        stamp = _sealed_at(state) or record.created
        return bool(stamp) and float(stamp) <= cutoff

    def _displaced_ids_locked(self):
        ids = set()
        for old, key, _handoff in self._displaced.values():
            if old is not None:
                ids.add(old.id)
            if key is not None:
                ids.add(key)
        return ids

    def _reclaim_run_files_locked(self, cutoff):
        """Delete closed, unreferenced run files older than the window."""
        referenced = set(self._run_states)
        referenced.update(record.id for record in self._sessions.values())
        referenced.update(self._displaced_ids_locked())
        try:
            entries = os.listdir(self._run_dir)
        except OSError:
            return 0
        removed = 0
        for entry in entries:
            if not entry.endswith(".json"):
                continue
            key = entry[:-len(".json")]
            if key in referenced:
                continue
            path = os.path.join(self._run_dir, entry)
            try:
                stamp = os.lstat(path)
            except OSError:
                continue
            if not statlib.S_ISREG(stamp.st_mode) or stamp.st_mtime > cutoff:
                continue
            try:
                os.unlink(path)
            except OSError:
                continue
            removed += 1
        return removed

    def _drop_locked(self, names, ids):
        """Remove records and their run states in one registry write.

        The registry write lands before any run-state file goes: until it
        does, a rollback still needs them.
        """
        sessions = {name: self._sessions.get(name) for name in names}
        files = {name: self._files.get(name) for name in names}
        run_keys = {name: self._run_keys.get(name) for name in names}
        states = {key: self._run_states.get(key) for key in ids}
        handoffs = dict(self._handoffs)
        try:
            for name in names:
                self._sessions.pop(name, None)
                self._files.pop(name, None)
                self._run_keys.pop(name, None)
            gone = set(names)
            for source in list(self._handoffs):
                if source in gone \
                        or (self._handoffs[source] or {}).get("name") in gone:
                    self._handoffs.pop(source, None)
            for key in ids:
                self._run_states.pop(key, None)
            self._write_document()
        except BaseException:
            self._handoffs = handoffs
            for name in names:
                if sessions[name] is not None:
                    self._sessions[name] = sessions[name]
                if files[name] is not None:
                    self._files[name] = files[name]
                if run_keys[name] is not None:
                    self._run_keys[name] = run_keys[name]
            for key in ids:
                if states[key] is not None:
                    self._run_states[key] = states[key]
            raise
        for key in ids:
            self._remove_run_state(key)
        return len(names)

    def attachable(self, name):
        with self._lock:
            record = self._sessions.get(name)
            return record if record is not None and record.phase == "running" \
                else None

    def recover(self, instance, skip=(), now=None):
        """A new instance owns no child: seal what the last one left open.

        A record whose process cannot be proven gone is named in `skip`: its
        name is released, its run stays open as unsealed evidence.
        """
        now = time.time() if now is None else now
        changed = []
        with self._lock:
            settled = 0
            for record in self._sessions.values():
                if record.owner.get("instance") == instance:
                    continue
                if not record.live():
                    continue
                state = self._run_states.get(record.id) \
                    or self._run_state_for(record.id) or {}
                record.phase = "exited"
                record.child = {"state": state.get("state") or "idle",
                                "clients": 0}
                record.started = None
                if state.get("open") and record.id not in set(skip):
                    state["ended"] = RunOutcome.seal(
                        {"aborted": state.get("aborted")},
                        state.get("state"), _announced(state), "lost", None,
                        now)
                    state["open"] = False
                    state["changed"] = now
                    self._write_run_state(record.id, state)
                settled += 1
                changed.append(record.id)
            if settled:
                self._write_document()
        for key in changed:
            self._changed(key)
        return settled

    # -- lookups -----------------------------------------------------------

    def run_state(self, name):
        with self._lock:
            canonical = self.resolve(name)
            if canonical is None:
                return None
            record = self._sessions[canonical]
            state = self._run_states.get(record.id)
            if state is None:
                state = self._run_state_for(record.id)
            if state is None:
                return None
            projection = dict(state)
            projection["name"] = record.name
            return projection

    def wait_snapshot(self, name):
        """One generation and its run evidence, under the store lock."""
        with self._lock:
            canonical = self._resolve_locked(name)
            if canonical is None:
                return None
            record = self._sessions[canonical]
            state = self._run_states.get(record.id) \
                or self._run_state_for(record.id)
            if state is None:
                return None
            return {
                "key": record.id,
                "name": record.name,
                "generation": record.generation,
                "hosted": record.live(),
                "announced": bool(state.get("announced")),
                "state": state.get("state"),
                "origin": state.get("origin"),
                "run": int(state.get("run") or 0),
                "seq": int(state.get("seq") or 0),
                "completedRun": int(state.get("completedRun") or 0),
                "completion": dict(state["completion"])
                if state.get("completion") else None,
                "ended": dict(state["ended"])
                if state.get("ended") else None,
                "activity": dict(record.activity)
                if record.activity is not None else None,
            }

    def set_change_listener(self, listener):
        """One callback for every change a waiter can wake on."""
        self._change_listener = listener

    def _changed(self, key):
        """Tell the listener a key moved, never under the store's own lock."""
        listener = self._change_listener
        if listener is None or key is None:
            return
        try:
            listener(key)
        except Exception:
            # The wait bookkeeping is the listener's business; a publish
            # that reached the disk stays published.
            pass

    def name_of(self, key):
        with self._lock:
            record = self._by_id(key)
            return record.name if record is not None else None

    def _by_id(self, key):
        for record in self._sessions.values():
            if record.id == key:
                return record
        return None

    # -- run-state files ---------------------------------------------------

    def _path_for(self, key):
        return os.path.join(self._run_dir, f"{key}.json")

    def _run_state_for(self, key):
        if not key:
            return None
        if key in self._run_states:
            return self._run_states[key]
        try:
            with open(self._path_for(key), "r", encoding="utf-8") as handle:
                state = json.load(handle)
        except (OSError, ValueError):
            return None
        if not isinstance(state, dict):
            return None
        self._run_states[key] = state
        return state

    def _open_run_state(self, record, previous, now):
        history = list((previous or {}).get("history") or [])
        if previous and previous.get("ended"):
            history.append(previous["ended"])
        state = {
            "v": 1,
            "boot": (record.owner or {}).get("boot"),
            "owner_pid": (record.owner or {}).get("pid"),
            "owner_token": (record.owner or {}).get("start"),
            "child_pid": None,
            "file": record.file,
            "state": "idle",
            "aborted": False,
            "announced": False,
            "run": 0,
            "seq": 0,
            "stamped": False,
            "origin": None,
            "completedRun": 0,
            "completion": None,
            "seen": now,
            "changed": now,
            "opened": now,
            "open": True,
            "ended": None,
            "history": history[-int(self._config.history_limit):],
        }
        self._run_states[record.id] = state
        self._write_run_state(record.id, state)

    def _write_run_state(self, key, state):
        directory = self._run_dir
        os.makedirs(directory, exist_ok=True)
        temporary = os.path.join(directory,
                                 f"{key}.{os.getpid()}.{uuid.uuid4().hex}.tmp")
        descriptor = os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY,
                             self._config.file_mode)
        try:
            with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
                handle.write(json.dumps(state, sort_keys=True))
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary, self._path_for(key))
        except BaseException:
            try:
                os.unlink(temporary)
            except OSError:
                pass
            raise

    def _remove_run_state(self, key):
        try:
            os.unlink(self._path_for(key))
        except OSError:
            pass


def _only_turn(current, state, origin, aborted, turn):
    """Whether a repeat of the last stamp only advances the model turn."""
    if turn is None or int(turn) <= int(current.get("turn") or 0):
        return False
    if state != current.get("state") or aborted is True:
        return False
    return (origin if state == "idle" else None) == current.get("origin")


def _announced(state):
    return bool(state.get("announced")) or int(state.get("seq") or 0) > 0


def _answering(state, turn):
    """The one model turn an offer raised at idle turn `turn` started."""
    return state is not None and state.get("state") in ("busy", "waiting") \
        and int(state.get("turn") or 0) == turn + 1


def _canonical(file):
    """A conversation's real path, so two spellings protect one file."""
    try:
        return os.path.realpath(file)
    except (OSError, ValueError):
        return file


def _pi_arguments(argv):
    """The arguments Pi itself receives, past the launcher's shell seam.

    The seam is the prefix `pi_platform` builds, so a shell's own words are
    never read as Pi options; an empty tail means Pi got no arguments."""
    arguments = list(argv or ())
    try:
        from pi_platform import ProcessControl
        prefix = ProcessControl().pi_argv()
    except Exception:
        return None
    if arguments[:len(prefix)] == prefix:
        return arguments[len(prefix):]
    return None


def _selects_conversation(argv):
    """Whether a launch resumes a conversation by a selector pi resolves."""
    arguments = list(argv or ())
    tail = _pi_arguments(argv)
    options = tail if tail is not None else arguments
    program = os.path.basename(arguments[0]).lower() if arguments else ""
    for index, arg in enumerate(options):
        if arg == "--":
            return False
        if arg in ("--resume", "--continue"):
            return True
        if arg not in ("-r", "-c"):
            continue
        if tail is not None or index == 0:
            return True
        # A bare `pi -r` names its program; `sh -c` does not.
        if index == 1 and program in ("pi", "pi.js", "pi.cmd", "pi.exe"):
            return True
    return False


def _sealed_at(state):
    """When a closed run state was sealed: its verdict, else its last move."""
    state = state or {}
    ended = state.get("ended")
    if isinstance(ended, dict) and isinstance(ended.get("at"), (int, float)) \
            and ended["at"] > 0:
        return float(ended["at"])
    changed = state.get("changed")
    if isinstance(changed, (int, float)) and changed > 0:
        return float(changed)
    return None


def _without_last_backing(doomed, stopped, preserve_file):
    """Keep the newest backing of a conversation this store still serves."""
    if preserve_file is None:
        return doomed
    backings = {}
    for record in stopped:
        if record.file:
            backings.setdefault(record.file, []).append(record)
    doomed_ids = {record.id for record in doomed}
    keep = set()
    for file, records in backings.items():
        if not preserve_file(file) or not os.path.isfile(file):
            continue
        if not all(record.id in doomed_ids for record in records):
            continue
        keep.add(max(records, key=lambda record: record.created or 0).id)
    return [record for record in doomed if record.id not in keep]


def _named_file(argv, dir_=None):
    """The conversation file a spawn's `--session` argument names.

    A relative argument means what it means to the run, so it is resolved
    against that run's own directory."""
    arguments = list(argv or [])
    for index, arg in enumerate(arguments[:-1]):
        if arg != "--session":
            continue
        target = arguments[index + 1]
        if dir_ and not os.path.isabs(target):
            return os.path.join(dir_, target)
        return target
    return None
