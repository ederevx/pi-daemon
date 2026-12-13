"""The session wire: reach, type into, stop and wait on a hosted session.

Every method here is named `comms.session.*`, so `comms.remote` forwards it
unchanged and the node that hosts the session is the one that validates and
answers it. Nothing here keeps a session: the sessions domain owns the runs
and the transcripts domain owns the conversations, and this module only
shapes what a caller asked for into what those two answer.
"""

from ..sessions.error import SessionError
from ..sessions.model import alternate_name
from ..transcripts.error import CatalogError
from ..transport.rpc_codec import INVALID_PARAMS, RpcError

PATH_LIMIT = 4096
GONE = "gone"
REPLACED = "replaced"
CURSOR_EXPIRED = "cursor-expired"


def wait_key(key):
    """The registry key a session wait holds under, apart from a mailbox."""
    return ("session", key)


def seal_reason(seal):
    """The word a sealed run's ending is reported as, or None."""
    if not isinstance(seal, dict):
        return None
    return seal.get("cause") or seal.get("verdict")


def observation_decision(snapshot, generation, target):
    """What one stored snapshot says about the run being waited for.

    The generation and the target run are fixed when the observation
    starts, so a name that changes hands or a later run that begins while
    a probe is out can never be read as the caller's run.
    """
    if snapshot["generation"] != generation:
        return "ended", REPLACED, None
    seal = snapshot["ended"]
    if seal:
        return "ended", seal_reason(seal) or "ended", None
    completion = snapshot["completion"]
    if completion and int(completion["run"]) == target:
        outcome = "aborted" if completion["aborted"] else "settled"
        return "ok", None, outcome
    if int(snapshot["completedRun"]) > target:
        return CURSOR_EXPIRED, CURSOR_EXPIRED, None
    return "ok", None, None


class SessionWire:
    """It validates the session wire and projects the two domains.

    `sessions` answers what a run is doing and prints, `transcripts`
    answers which conversations exist and what one did; this class owns no
    answer of its own and no state.
    """

    def __init__(self, sessions, transcripts, config, node_id):
        self._sessions = sessions
        self._transcripts = transcripts
        self._config = config
        self._node_id = node_id

    def handlers(self, control=True):
        handlers = {"comms.session.list": self.list,
                    "comms.session.conversations": self.conversations}
        if control:
            handlers.update({"comms.session.open": self.open,
                             "comms.session.inspect": self.inspect,
                             "comms.session.input": self.input,
                             "comms.session.stop": self.stop})
        return handlers

    # -- what exists -------------------------------------------------------

    def list(self, _sender, params):
        include_stopped = params.get("all") is True
        views = self._sessions.sessions(include_stopped)
        return {"status": "ok", "nodeId": self._node_id,
                "sessions": [self._view(view) for view in views],
                "stopped": 0 if include_stopped
                else self._sessions.stopped_count()}

    def conversations(self, _sender, params):
        page = self._call(self._catalog().conversations,
                          self._path(params.get("dir")),
                          self._count(params.get("limit")),
                          self._text(params.get("after"), "after"))
        return dict(page, status="ok", nodeId=self._node_id)

    # -- reaching one ------------------------------------------------------

    def open(self, _sender, params):
        file, dir_ = self._target(params)
        answer = self._call(self._sessions.open, file, dir_)
        return dict(answer, nodeId=self._node_id)

    def inspect(self, _sender, params):
        """Whether one named session runs and still owns a conversation."""
        answer = self._call(self._sessions.inspect, self._name(params))
        return dict(answer, kind="session-inspection", nodeId=self._node_id)

    def input(self, _sender, params):
        name = self._name(params)
        text = self._text(params.get("text"), "text")
        if text is None:
            raise RpcError(INVALID_PARAMS, "text is required")
        # One snapshot taken before the text is typed: the generation it
        # names is the one that receives the bytes, and the run it counts
        # is the one the returned cursor follows however soon it answers.
        snapshot = self._sessions.wait_snapshot(name)
        if snapshot is None:
            raise RpcError(INVALID_PARAMS, "no-session")
        answer = self._call(self._sessions.input_run, snapshot, text)
        return dict(answer, status="ok", nodeId=self._node_id,
                    cursor=self._run_cursor(
                        snapshot, self._input_target(snapshot)))

    def stop(self, _sender, params):
        name = self._name(params)
        answer = self._call(self._sessions.stop, name)
        return dict(answer, status="ok", nodeId=self._node_id)

    # -- waiting on one ----------------------------------------------------

    def wait_plan(self, _sender, params):
        """One validated observation, as the held registry needs it."""
        return self._observe_plan(params)

    # -- observing one run -------------------------------------------------

    def _observe_plan(self, params):
        """One state observation, held by the registry until it changes.

        The generation and the target run are taken once, from the state
        the caller's cursor or the request itself names, so every later
        probe reads the same run.
        """
        name = self._name(params)
        supplied = params.get("cursor")
        snapshot = self._sessions.wait_snapshot(name)
        timeout = self._millis(params.get("timeoutMs"))
        if timeout is None:
            timeout = self._config.comms_wait_max
        timeout = min(timeout, self._config.comms_wait_max)
        if snapshot is None:
            if supplied is None:
                raise RpcError(INVALID_PARAMS, "no-session")
            return self._absent_plan(name, supplied)
        cursor = self._observe_cursor(supplied, snapshot)
        baseline = cursor or self._run_cursor(
            snapshot, max(1, int(snapshot["run"])))
        plan = {"name": snapshot["name"],
                "cursor": cursor,
                "baseline": baseline,
                "generation": baseline["generation"],
                "targetRun": baseline["targetRun"]}

        def probe(expired):
            return self._observe_probe(plan, expired)

        return {"key": wait_key(snapshot["key"]), "probe": probe,
                "timeout": timeout}

    def _absent_plan(self, name, supplied):
        """A continuation whose session left is over, not an error."""
        recorded = supplied.get("name") if isinstance(supplied, dict) else None
        if not isinstance(recorded, str) or recorded not in (
                name, alternate_name(name)):
            raise RpcError(INVALID_PARAMS, "a cursor belongs to one session")
        cursor = self._observe_cursor(supplied, {"name": recorded})
        page = {"status": "ended", "name": cursor["name"],
                "nodeId": self._node_id,
                "started": cursor["run"] >= cursor["targetRun"],
                "reason": GONE, "cursor": cursor,
                "maxWaitMs": self._max_wait_ms()}

        def probe(_expired):
            return page, None

        return {"key": wait_key(name), "probe": probe, "timeout": 0.0}

    def _observe_probe(self, plan, expired):
        """One look at the run record, answered when it says something new.

        A first request answers with what it found unless nothing has
        happened yet: a peer that never ran is still owed its first run,
        which is exactly what the hold waits for.
        """
        snapshot = self._sessions.wait_snapshot(plan["name"])
        if snapshot is None:
            page = {"status": "ended", "name": plan["name"],
                    "nodeId": self._node_id, "reason": GONE,
                    "started": plan["baseline"]["run"] >= plan["targetRun"],
                    "cursor": plan["baseline"],
                    "maxWaitMs": self._max_wait_ms()}
            return page, None
        if snapshot["generation"] != plan["generation"]:
            # The name changed hands: the successor's state, seal and cursor
            # are not this run's evidence.
            page = {"status": "ended", "name": plan["name"],
                    "nodeId": self._node_id, "reason": REPLACED,
                    "started": plan["baseline"]["run"] >= plan["targetRun"],
                    "cursor": plan["baseline"],
                    "maxWaitMs": self._max_wait_ms()}
            return page, None
        page = self._observation(plan, snapshot)
        if page["status"] in ("ended", CURSOR_EXPIRED) or \
                page.get("outcome"):
            return page, None
        cursor = plan["cursor"]
        if cursor is None:
            if page["started"] or page["state"] in ("busy", "waiting"):
                return page, None
        elif page["cursor"]["seq"] > cursor["seq"] or \
                page["cursor"]["run"] > cursor["run"]:
            return page, None
        if expired:
            page["status"] = "timed-out"
            if not page["started"]:
                page["reason"] = "not-started"
            return page, None
        return None, None

    def _observation(self, plan, snapshot):
        """The one shape a state observation is answered in."""
        status, reason, outcome = observation_decision(
            snapshot, plan["generation"], plan["targetRun"])
        page = {"status": status, "name": snapshot["name"],
                "nodeId": self._node_id, "state": snapshot["state"],
                "origin": snapshot["origin"],
                "started": int(snapshot["run"]) >= plan["targetRun"],
                "cursor": self._run_cursor(snapshot, plan["targetRun"]),
                "maxWaitMs": self._max_wait_ms()}
        if outcome:
            page["outcome"] = outcome
        if reason:
            page["reason"] = reason
        seal = snapshot["ended"]
        if seal:
            page["verdict"] = seal.get("verdict")
            page["signal"] = seal.get("signal")
            page["exit"] = seal.get("exit")
        # Only the exact run this page answers may name what it is doing: a
        # record keeps a completion beside a successor's live state, and a
        # successor's command is not this run's evidence.
        activity = snapshot.get("activity")
        if (status == "ok" and not outcome and snapshot["hosted"] and
                not snapshot["ended"] and
                snapshot["state"] in ("busy", "waiting") and
                snapshot["generation"] == plan["generation"] and
                int(snapshot["run"]) == plan["targetRun"] and
                isinstance(activity, dict) and
                activity.get("generation") == plan["generation"] and
                activity.get("run") == plan["targetRun"]):
            page["activity"] = {field: activity[field]
                                for field in ("id", "tool", "detail", "run")
                                if field in activity}
        return page

    def _run_cursor(self, snapshot, target):
        """One observation cursor, naming the run it follows."""
        return {"version": 2, "nodeId": self._node_id,
                "name": snapshot["name"],
                "generation": snapshot["generation"],
                "targetRun": target, "run": int(snapshot["run"]),
                "seq": int(snapshot["seq"])}

    def _input_target(self, snapshot):
        """The run the caller's text is expected to start or carry on."""
        if snapshot["state"] in ("busy", "waiting"):
            return max(1, int(snapshot["run"]))
        return max(1, int(snapshot["run"]) + 1)

    def _max_wait_ms(self):
        return int(self._config.comms_wait_max * 1000)

    def _observe_cursor(self, value, snapshot):
        """One validated observation cursor, against the record it names."""
        if value is None:
            return None
        name = snapshot["name"]
        if not isinstance(value, dict) or value.get("name") != name:
            raise RpcError(INVALID_PARAMS, "a cursor belongs to one session")
        if value.get("version") != 2:
            raise RpcError(INVALID_PARAMS, "unsupported observation cursor")
        if value.get("nodeId") != self._node_id:
            raise RpcError(INVALID_PARAMS, "a cursor belongs to one node")
        cursor = {"version": 2, "nodeId": self._node_id, "name": name,
                  "generation": value.get("generation")}
        if not isinstance(cursor["generation"], str) or \
                not cursor["generation"]:
            raise RpcError(INVALID_PARAMS,
                           "cursor.generation must be a generation")
        for field in ("targetRun", "run", "seq"):
            number = value.get(field)
            if isinstance(number, bool) or not isinstance(number, int) or \
                    number < 0:
                raise RpcError(INVALID_PARAMS,
                               f"cursor.{field} must be a number")
            cursor[field] = number
        if cursor["targetRun"] < 1:
            raise RpcError(INVALID_PARAMS, "cursor.targetRun must be a run")
        if cursor["targetRun"] > cursor["run"] + 1:
            raise RpcError(INVALID_PARAMS, "cursor.targetRun is too far ahead")
        if cursor["generation"] == snapshot.get("generation") and (
                cursor["run"] > int(snapshot.get("run") or 0) or
                cursor["seq"] > int(snapshot.get("seq") or 0)):
            raise RpcError(INVALID_PARAMS, "cursor is ahead of the run")
        return cursor

    def _target(self, params):
        """The conversation one open names, and the directory it runs in."""
        given = [key for key in ("name", "file", "sessionId")
                 if params.get(key) is not None]
        if len(given) != 1:
            raise RpcError(INVALID_PARAMS,
                           "exactly one of name, file or sessionId")
        dir_ = self._path(params.get("dir"))
        if given[0] == "name":
            recorded = self._sessions.recorded(self._name(params))
            if recorded is None:
                raise RpcError(INVALID_PARAMS, "no-session")
            if not recorded.get("file"):
                raise RpcError(INVALID_PARAMS, "no-file")
            return recorded["file"], dir_ or recorded.get("dir")
        if given[0] == "file":
            file = self._path(params.get("file"))
            if not file or not self._transcripts.owns(file):
                raise RpcError(INVALID_PARAMS, "bad-transcript")
            return file, dir_ or self._cwd(file)
        entry = self._call(self._catalog().resolve,
                           self._text(params.get("sessionId"), "sessionId"))
        return entry["file"], dir_ or entry.get("cwd")

    def _cwd(self, file):
        entry = self._catalog().entry(file)
        return entry.get("cwd") if entry else None

    def _catalog(self):
        catalog = self._transcripts.catalog()
        if catalog is None:
            raise RpcError(INVALID_PARAMS, "transcripts are not served here")
        return catalog

    def _name(self, params):
        name = self._text(params.get("name"), "name")
        if not name:
            raise RpcError(INVALID_PARAMS, "name is required")
        if len(name) > self._config.comms_agent_id_limit:
            raise RpcError(INVALID_PARAMS, "name must be short")
        return name

    @staticmethod
    def _text(value, label):
        if value is None:
            return None
        if not isinstance(value, str) or "\x00" in value:
            raise RpcError(INVALID_PARAMS, f"{label} must be text")
        return value

    @staticmethod
    def _path(value):
        if value is None:
            return None
        if not isinstance(value, str) or not value or \
                len(value) > PATH_LIMIT:
            raise RpcError(INVALID_PARAMS, "a path is required")
        return value

    @staticmethod
    def _count(value):
        if value is None:
            return None
        if isinstance(value, bool) or not isinstance(value, int) or value < 1:
            raise RpcError(INVALID_PARAMS, "limit must be a positive integer")
        return value

    @staticmethod
    def _millis(value):
        if value is None:
            return None
        if isinstance(value, bool) or not isinstance(value, (int, float)) or \
                value < 0:
            raise RpcError(INVALID_PARAMS,
                           "a number of milliseconds is required")
        return float(value) / 1000.0

    @staticmethod
    def _call(call, *args):
        try:
            return call(*args)
        except (SessionError, CatalogError) as failure:
            raise RpcError(INVALID_PARAMS, failure.code) from None

    @staticmethod
    def _view(view):
        return {field: view.get(field) for field in
                ("name", "state", "dir", "attached", "clients", "file",
                 "phase", "fileExists") if field in view}
