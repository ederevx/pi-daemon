"""The ask-only reaper: it offers an ending, and only the session accepts."""

import json
import os
import sys
import threading
import time
import traceback
import uuid

from ..atomic_state_file import AtomicStateFile

# The offer lives where only this protocol reads: an extension from before
# the offer existed watches the older directory, and its tool ends a session
# on any answer at all.
REQUEST_DIR = "reap-offers"

# Directories this daemon wrote offers to before, and must still clear: a
# request left there by a killed predecessor is readable by an extension
# that outlived it, and such an extension ends its session on any answer.
RETIRED_REQUEST_DIRS = ("gc-reap",)


class GcReaper:
    """It owns the per-session offer and nothing about the process.

    A due session is told to reap itself through one request file, and the
    daemon never signals it. Accepting the offer claims the run's relay
    admission (no viewer may attach, no input may land), records the
    voluntary ending, and leaves the session's own clean shutdown to end
    it. One offer stands per idle episode: a new attachment, a detach, real
    input, or a model run after the one that answered it starts another, so
    a declined offer is not repeated and the run that answers it is not an
    episode.
    """

    def __init__(self, state_root, store, relay, config, clock=time.time):
        self._directory = os.path.join(state_root, REQUEST_DIR)
        self._store = store
        self._relay = relay
        self._config = config
        self._clock = clock
        self._offers = {}
        self._lock = threading.RLock()

    def directory(self):
        return self._directory

    def request_path(self, name):
        return os.path.join(self._directory, "%s.json" % name)

    def sweep(self, now=None):
        """Offer the request to every run that is due; return their names."""
        with self._lock:
            return self._sweep(now)

    def _sweep(self, now):
        now = self._clock() if now is None else now
        window = self._config.session_reap_idle_hours
        if window <= 0:
            return []
        offered = []
        live = self._store.live()
        names = {record.name for record in live}
        # An offer lives only as long as the run it named: a reaped name is
        # offered again after a revive, and a name that left the roster
        # leaves no request behind.
        for name in list(self._offers):
            if name not in names:
                self._forget(name)
        for record in live:
            if self._offer_due(record.name, now, window):
                offered.append(record.name)
        return offered

    def acknowledge(self, name, request_id, run=None, generation=None,
                    empty=False):
        """Consume the offer in the turn it was raised for, or refuse it.

        The identity, the request id and the relay's own activity revision
        must all still match, and the run must still be inside the model
        turn the offer was raised for: an offer a later turn reached is
        refused rather than charged to it. An `empty` answer comes from a
        session with no conversation: it is accepted only while the run
        still rests at the offer's own idle turn, with no model turn since.
        A refusal is an answer, not an error, so a client can tell the
        daemon did not act.
        """
        with self._lock:
            offer = self._named(name, request_id, run, generation)
            fenced = self._store.reap_idle if empty else self._store.reap_turn
            if offer is None or not fenced(
                    offer["run"], offer["generation"], offer["turn"]):
                return {"acknowledged": False}
            if not offer["claimed"]:
                if not self._claim(offer, empty):
                    return {"acknowledged": False}
                offer["claimed"] = True
                offer["claimedAt"] = self._clock()
                self._remove(name)
            return {"acknowledged": True, "requestId": request_id}

    def release(self, name, request_id, run=None, generation=None):
        """Hand back a claim whose acknowledgement never reached it."""
        with self._lock:
            offer = self._named(name, request_id, run, generation)
            if offer is None:
                return False
            released = self._hand_back(offer)
            self._forget(name)
            return released

    def purge(self):
        """Drop requests a previous run left: no stale offer may fire."""
        self._discard_directory(self._directory)
        parent = os.path.dirname(self._directory)
        for name in RETIRED_REQUEST_DIRS:
            self._discard_directory(os.path.join(parent, name))

    # -- internals ---------------------------------------------------------

    def _named(self, name, request_id, run, generation):
        """The offer this acknowledgement names, or none."""
        offer = self._offers.get(name)
        if offer is None or offer["requestId"] != request_id \
                or (run is not None and offer["run"] != run) \
                or (generation is not None
                    and offer["generation"] != generation):
            return None
        return offer

    def _claim(self, offer, empty=False):
        """Take the relay claim and the reason together, or neither."""
        marked = False
        try:
            if self._relay.claim_reap(offer["run"], offer["generation"],
                                      offer["revision"], offer["requestId"]):
                marked = self._store.mark_reap(
                    offer["run"], offer["generation"], offer["turn"],
                    empty=empty)
        except Exception:
            traceback.print_exc(file=sys.stderr)
        if not marked:
            # A claim that timed out may still land; the relay's queue is in
            # order, so this release runs behind it.
            self._hand_back(offer)
        return marked

    def _hand_back(self, offer):
        """Give back whatever this offer took, on both sides."""
        released = False
        try:
            released = self._relay.release_reap(
                offer["run"], offer["generation"], offer["requestId"])
        except Exception:
            traceback.print_exc(file=sys.stderr)
        try:
            self._store.clear_reap(offer["run"], offer["generation"])
        except Exception:
            traceback.print_exc(file=sys.stderr)
        return released

    def _abandoned(self, offer, candidate, now):
        """A claimed run that went on living: its ending never came."""
        if candidate["turn"] > offer["turn"] + 1:
            return True
        if candidate["state"] != "idle" or candidate["since"] is None:
            return False
        settled = max(candidate["since"], offer.get("claimedAt", 0))
        return now - settled > self._config.reap_claim_grace

    @staticmethod
    def _discard_directory(directory):
        try:
            entries = os.listdir(directory)
        except OSError:
            return
        for entry in entries:
            if entry.endswith(".json"):
                GcReaper._discard(os.path.join(directory, entry))

    def _offer_due(self, name, now, window):
        candidate = self._store.reap_candidate(name)
        if candidate is None:
            self._forget(name)
            return False
        current = self._offers.get(name)
        if current is not None and (current["run"] != candidate["run"]
                                    or current["generation"]
                                    != candidate["generation"]):
            # A successor under the same name never saw this episode, and
            # the claim it would inherit belongs to the run that ended.
            self._forget(name)
            current = None
        if current is not None and current["claimed"]:
            if self._abandoned(current, candidate, now):
                self._hand_back(current)
                self._forget(name)
            return False
        if current is not None and candidate["state"] == "idle" \
                and candidate["turn"] > current["turn"]:
            # Its run ended unanswered: withdraw the file so a reloaded
            # extension cannot surface it again. The entry stays, and the
            # turn the answering run ended on is remembered once, so however
            # many turns that run took, the episode is not re-asked.
            self._remove(name)
            current.setdefault("answered", candidate["turn"])
            # A separate run finishing before the next sweep is not told
            # apart here and counts as the answer.
        if candidate["phase"] != "running" \
                or candidate["desired"] != "running" \
                or candidate["state"] != "idle" \
                or not candidate["published"]:
            return False
        activity = self._relay.reap_activity(candidate["run"],
                                             candidate["generation"])
        if activity is None or activity["viewers"] > 0:
            return False
        if candidate["since"] is None:
            return False
        if now - candidate["since"] < window * 3600 \
                or now - activity["at"] < window * 3600:
            return False
        # One offer per idle episode: it stands until real activity renews
        # the episode; the run that answers it, of any length, does not.
        if current is not None \
                and current["revision"] == activity["revision"] \
                and candidate["turn"] <= current.get("answered",
                                                     current["turn"] + 1):
            return False
        return self._write(name, candidate, activity["revision"], now)

    def _write(self, name, candidate, revision, now):
        request_id = uuid.uuid4().hex
        request = {
            "id": name,
            "ts": now,
            "requestId": request_id,
            "run": candidate["run"],
            "generation": candidate["generation"],
            "answers": ["turn", "empty"],
        }
        try:
            if not self._safe_name(name):
                return False
            AtomicStateFile(self.request_path(name), self._config.file_mode,
                            self._config.write_retries,
                            self._config.write_retry_delay).write_dict(request)
        except OSError:
            return False
        self._offers[name] = {
            "run": candidate["run"],
            "generation": candidate["generation"],
            "requestId": request_id,
            "revision": revision,
            "turn": candidate["turn"],
            "claimed": False,
        }
        return True

    def _forget(self, name):
        if self._offers.pop(name, None) is not None:
            self._remove(name)

    @staticmethod
    def _safe_name(name):
        """A name with a separator is refused here, not by the filesystem."""
        return bool(name) and name not in (".", "..") and os.sep not in name \
            and not (os.altsep and os.altsep in name)

    def _remove(self, name):
        self._discard(self.request_path(name))

    @staticmethod
    def _discard(path):
        try:
            os.unlink(path)
        except OSError:
            pass


def load_request(path):
    """One request as its reader sees it, or None when it is not there."""
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, ValueError):
        return None
