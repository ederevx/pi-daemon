#!/usr/bin/env python3
"""The session wire over stub domains: what it asks, and what it answers.

The wire owns no state, so every question here goes to a stub that records
it: a sessions stub for what a run is doing, and a transcripts stub for
what a catalog lists and what one conversation did. The tests hold the
projection (list, conversations, open), the wait's page shape (activity,
state, ended, budget), and the refusals a caller must get before anything
is read.
"""

import os
import shutil
import sys
import tempfile
import threading
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(
    os.path.abspath(__file__))), "pi", "lib"))

from pi_daemon.comms.session_wire import (  # noqa: E402
    OBSERVE, SessionWire, wait_key)
from pi_daemon.comms.wait_registry import WaitRegistry  # noqa: E402
from pi_daemon.config import ServiceConfig  # noqa: E402
from pi_daemon.sessions.store import SessionStore  # noqa: E402
from isolation import host_scratch  # noqa: E402
from pi_daemon.sessions.error import SessionError  # noqa: E402
from pi_daemon.transcripts.error import CatalogError  # noqa: E402
from pi_daemon.transport.rpc_codec import INVALID_PARAMS, RpcError  # noqa: E402

# The transcript-shaped wait the wire still serves beside the observation.
WAIT = "comms.session.wait"
FILE = "/home/a/.pi/agent/sessions/-home-a/2026-01-01T00-00-00_s1.jsonl"


def config(**overrides):
    return ServiceConfig.load(overrides=overrides)


class FakeSessions:
    """The sessions domain as the wire asks it."""

    def __init__(self):
        self.live = {"pi-a": {"id": "k-a", "file": FILE}}
        self.views = [{"name": "pi-a", "state": "busy", "dir": "/home/a",
                       "attached": True, "clients": 1, "file": FILE,
                       "phase": None}]
        self.states = {}
        self.seals = {}
        self.opened = []
        self.inputs = []
        self.sent = []
        self.stopped = []
        self.snapshot = {"key": "k-a", "name": "pi-a", "generation": "g1",
                         "hosted": True, "announced": True,
                         "state": "busy", "origin": None, "run": 1,
                         "seq": 3, "completedRun": 0, "completion": None,
                         "ended": None}

    def sessions(self, include_stopped=False):
        return list(self.views)

    def stopped_count(self):
        return 2

    def key(self, name):
        return self.live[name]["id"] if name in self.live else None

    def recorded_file(self, name):
        return self.live.get(name, {}).get("file")

    def recorded(self, name):
        if name not in self.live:
            return None
        return {"name": name, "dir": "/home/a", "file": self.live[name]["file"]}

    def run_state(self, name):
        if name not in self.live:
            raise SessionError("no-session")
        return {"name": name,
                "record": {"state": "busy", "seq": self.states.get(name, 3),
                           "ended": self.seals.get(name), "history": []},
                "hosted": True}

    def open(self, file, dir_=None):
        self.opened.append((file, dir_))
        return {"status": "hosted", "name": "pi-new", "state": "busy",
                "dir": dir_ or "/tmp", "file": file, "created": True}

    def input(self, name, text):
        self.inputs.append((name, text))
        return {"name": name, "bytes": len(text)}

    def wait_snapshot(self, name):
        canonical = name
        if canonical not in self.live:
            alternate = name[3:] if name.startswith("pi-") else "pi-" + name
            canonical = alternate if alternate in self.live else None
        if canonical is None:
            return None
        return dict(self.snapshot)

    def input_run(self, snapshot, text):
        self.sent.append((snapshot["key"], snapshot["generation"], text))
        return {"name": snapshot["name"], "bytes": len(text)}

    def stop(self, name):
        self.stopped.append(name)
        return {"name": name, "stopped": True}


class FakeCatalog:
    """The conversation catalog as the wire asks it."""

    def __init__(self):
        self.asked = []
        self.activities = {}
        self.page = 50
        self.resolved = {FILE: {"sessionId": "sess-1", "file": FILE,
                               "cwd": "/home/a"}}

    def conversations(self, dir_, limit=None, after=None):
        self.asked.append(("conversations", dir_, limit, after))
        if after == "expired":
            raise CatalogError("bad-cursor")
        return {"conversations": [{"sessionId": "sess-1", "file": FILE}],
                "next": None, "total": 1}

    def resolve(self, session_id):
        for entry in self.resolved.values():
            if entry["sessionId"] == session_id:
                return entry
        raise CatalogError("ambiguous-session")

    def entry(self, file):
        return self.resolved.get(file)

    def head(self, file):
        self.asked.append(("head", file))
        events = self.activities.get(file, [])
        return events[-1]["entryId"] if events else None

    def activity(self, file, cursor, text_chars, page=None):
        self.asked.append(("activity", file, cursor, text_chars))
        events = self.activities.get(file, [])
        if cursor is not None:
            if cursor not in [event["entryId"] for event in events]:
                raise CatalogError("bad-cursor")
            events = [event for event in events
                      if event["entryId"] > cursor]
        # The real catalog reads whole entries and yields what each one
        # says; a row whose kind is not set says nothing at all.
        grouped = []
        for event in events:
            if grouped and grouped[-1][0] == event["entryId"]:
                grouped[-1][1].append(event)
            else:
                grouped.append((event["entryId"], [event]))
        read = grouped[:page or self.page]
        return {"events": [event for _id, group in read for event in group
                            if event.get("kind")],
                "next": read[-1][0] if read else cursor,
                "hasMore": len(grouped) > len(read)}


class FakeTranscripts:
    """The transcripts domain: ownership and the catalog it serves."""

    def __init__(self, owned=(FILE,), catalog=None):
        self.owned = set(owned)
        self._catalog = catalog or FakeCatalog()

    def owns(self, file):
        return file in self.owned

    def catalog(self):
        return self._catalog


class WireCase(unittest.TestCase):

    def wire(self, sessions=None, transcripts=None, **overrides):
        self.sessions = sessions or FakeSessions()
        self.transcripts = transcripts or FakeTranscripts()
        return SessionWire(self.sessions, self.transcripts,
                           config(**overrides), "node-a")

    def refused(self, call, *args):
        with self.assertRaises(RpcError) as caught:
            call(*args)
        self.assertEqual(caught.exception.code, INVALID_PARAMS)
        return str(caught.exception.message)


class ListTests(WireCase):

    def test_a_live_listing_projects_the_domain_fields(self):
        answer = self.wire().list(None, {})
        self.assertEqual(answer["status"], "ok")
        self.assertEqual(answer["nodeId"], "node-a")
        self.assertEqual(answer["stopped"], 2)
        self.assertEqual(answer["sessions"][0]["name"], "pi-a")
        self.assertEqual(answer["sessions"][0]["state"], "busy")
        self.assertNotIn("fileExists", answer["sessions"][0])

    def test_all_lists_the_ended_records_too(self):
        sessions = FakeSessions()
        sessions.views.append({"name": "pi-b", "state": None,
                               "dir": "/home/b", "attached": False,
                               "clients": 0, "file": None, "phase": "exit",
                               "fileExists": False})
        answer = self.wire(sessions).list(None, {"all": True})
        self.assertEqual(answer["stopped"], 0)
        self.assertEqual(len(answer["sessions"]), 2)
        self.assertEqual(answer["sessions"][1]["phase"], "exit")

    def test_conversations_passes_the_page_through(self):
        wire = self.wire()
        answer = wire.conversations(None, {"dir": "/home/a", "limit": 5,
                                           "after": None})
        self.assertEqual(answer["status"], "ok")
        self.assertEqual(answer["total"], 1)
        self.assertEqual(self.transcripts._catalog.asked,
                         [("conversations", "/home/a", 5, None)])

    def test_a_bad_cursor_is_the_catalogs_refusal(self):
        wire = self.wire()
        self.assertEqual(self.refused(wire.conversations, None,
                                      {"dir": "/home/a", "after": "expired"}),
                         "bad-cursor")

    def test_a_listing_without_a_catalog_is_refused(self):
        wire = self.wire(transcripts=FakeTranscripts())
        self.transcripts._catalog = None
        self.refused(wire.conversations, None, {"dir": "/home/a"})


class OpenTests(WireCase):

    def test_a_name_reaches_the_run_that_holds_it(self):
        answer = self.wire().open(None, {"name": "pi-a"})
        self.assertEqual(answer["status"], "hosted")
        self.assertEqual(self.sessions.opened, [(FILE, "/home/a")])

    def test_an_unknown_name_is_refused(self):
        wire = self.wire()
        self.assertEqual(self.refused(wire.open, None, {"name": "nope"}),
                         "no-session")

    def test_a_name_without_a_file_is_refused(self):
        sessions = FakeSessions()
        sessions.live["pi-z"] = {"id": "k-z", "file": None}
        wire = self.wire(sessions)
        self.assertEqual(self.refused(wire.open, None, {"name": "pi-z"}),
                         "no-file")

    def test_a_file_outside_the_store_is_refused(self):
        wire = self.wire()
        self.assertEqual(self.refused(wire.open, None, {"file": "/etc/x"}),
                         "bad-transcript")

    def test_a_file_uses_the_conversations_own_directory(self):
        answer = self.wire().open(None, {"file": FILE})
        self.assertEqual(answer["name"], "pi-new")
        self.assertEqual(self.sessions.opened, [(FILE, "/home/a")])

    def test_an_explicit_directory_wins_over_the_header(self):
        self.wire().open(None, {"file": FILE, "dir": "/srv/x"})
        self.assertEqual(self.sessions.opened, [(FILE, "/srv/x")])

    def test_a_session_id_resolves_through_the_catalog(self):
        self.wire().open(None, {"sessionId": "sess-1"})
        self.assertEqual(self.sessions.opened, [(FILE, "/home/a")])

    def test_exactly_one_target_is_required(self):
        wire = self.wire()
        self.refused(wire.open, None, {})
        self.refused(wire.open, None, {"name": "pi-a", "file": FILE})

    def test_a_non_transcript_file_is_refused_without_a_catalog(self):
        self.transcripts = None
        wire = self.wire()
        self.transcripts._catalog = None
        self.refused(wire.open, None, {"sessionId": "sess-1"})


class ControlTests(WireCase):

    def test_input_writes_the_text_and_reports_the_bytes(self):
        answer = self.wire().input(None, {"name": "pi-a", "text": "hi\r"})
        self.assertEqual(answer["status"], "ok")
        self.assertEqual(self.sessions.sent,
                         [("k-a", "g1", "hi\r")])
        self.assertEqual(answer["bytes"], 3)

    def test_input_needs_text(self):
        self.refused(self.wire().input, None, {"name": "pi-a"})

    def test_input_returns_the_run_its_text_starts(self):
        sessions = FakeSessions()
        sessions.snapshot.update(state="idle", run=2, seq=7)
        wire = self.wire(sessions)
        answer = wire.input(None, {"name": "pi-a", "text": "hi\r",
                                   "cursorVersion": 2})
        # Idle: the text is expected to start run 3, and the cursor names
        # the generation the text was handed to, not whatever takes the
        # name later.
        self.assertEqual(answer["cursor"],
                         {"version": 2, "nodeId": "node-a", "name": "pi-a",
                          "generation": "g1", "targetRun": 3, "run": 2,
                          "seq": 7})

    def test_input_into_a_running_session_follows_its_own_run(self):
        wire = self.wire()
        self.sessions.snapshot.update(state="waiting", run=2)
        answer = wire.input(None, {"name": "pi-a", "text": "x",
                                   "cursorVersion": 2})
        self.assertEqual(answer["cursor"]["targetRun"], 2)

    def test_input_on_an_unknown_session_is_refused(self):
        self.assertEqual(self.refused(self.wire().input, None,
                                      {"name": "nope", "text": "x"}),
                         "no-session")

    def test_stop_names_the_session(self):
        answer = self.wire().stop(None, {"name": "pi-a"})
        self.assertEqual(self.sessions.stopped, ["pi-a"])
        self.assertEqual(answer["stopped"], True)

    def test_a_session_error_is_a_refusal(self):
        sessions = FakeSessions()
        wire = self.wire(sessions)

        def refuse(snapshot, text):
            raise SessionError("write-failed")

        sessions.input_run = refuse
        self.assertEqual(self.refused(wire.input, None,
                                      {"name": "pi-a", "text": "x"}),
                         "write-failed")

    def test_control_methods_are_absent_when_they_are_off(self):
        wire = self.wire()
        self.assertEqual(sorted(wire.handlers(False)),
                         ["comms.session.conversations",
                          "comms.session.list"])


class WaitTests(WireCase):

    def page(self, wire, params):
        plan = wire.wait_plan(None, WAIT, params)
        reply, wake = plan["probe"](False)
        return plan, reply, wake

    def observe(self, wire, params, expired=False):
        plan = wire.wait_plan(None, OBSERVE, params)
        reply, wake = plan["probe"](expired)
        return plan, reply, wake

    def held(self, state_seq):
        """A cursor with nothing new behind it."""
        return {"name": "pi-a", "activity": None,
                "stateSeq": state_seq}

    def test_a_wait_without_a_cursor_answers_at_once_from_the_newest_entry(self):
        wire = self.wire()
        self.transcripts._catalog.activities[FILE] = [
            {"entryId": "m1", "kind": "tool_call", "text": "ls"}]
        plan, reply, wake = self.page(wire, {"name": "pi-a"})
        self.assertEqual(plan["timeout"], 0.0)
        self.assertIsNone(wake)
        self.assertEqual(plan["key"], wait_key("k-a"))
        self.assertEqual(reply["status"], "ok")
        self.assertEqual(reply["events"], [])
        self.assertEqual(reply["cursor"], {"name": "pi-a", "activity": "m1",
                                           "stateSeq": 3})
        self.assertEqual(reply["maxWaitMs"], 60000)
        self.assertEqual(self.transcripts._catalog.asked[0], ("head", FILE))

    def test_a_wait_with_nothing_new_looks_again_after_the_poll(self):
        plan = self.wire().wait_plan(None, WAIT, {"name": "pi-a",
                                           "cursor": self.held(3)})
        reply, wake = plan["probe"](False)
        self.assertIsNone(reply)
        self.assertAlmostEqual(wake - time.monotonic(),
                               config().comms_feed_poll, delta=0.2)

    def test_a_deadline_answers_a_page_that_found_nothing(self):
        plan = self.wire().wait_plan(None, WAIT, {"name": "pi-a",
                                           "cursor": self.held(3)})
        reply, wake = plan["probe"](True)
        self.assertIsNone(wake)
        self.assertEqual(reply["status"], "timed-out")
        self.assertEqual(reply["events"], [])

    def test_a_state_change_answers_a_hold(self):
        plan = self.wire().wait_plan(None, WAIT, {"name": "pi-a",
                                           "cursor": self.held(2)})
        reply, wake = plan["probe"](False)
        self.assertIsNone(wake)
        self.assertEqual(reply["events"], [{"type": "state", "state": "busy",
                                            "seq": 3}])

    def test_a_wait_learns_the_run_ended_from_its_seal(self):
        sessions = FakeSessions()
        sessions.seals["pi-a"] = {"verdict": "exited", "cause": "exit"}
        plan = self.wire(sessions).wait_plan(None, WAIT, {"name": "pi-a",
                                                    "cursor": self.held(3)})
        reply, wake = plan["probe"](False)
        self.assertIsNone(wake)
        self.assertEqual(reply["status"], "ended")
        self.assertEqual(reply["events"], [{"type": "ended",
                                             "reason": "exit"}])

    def test_a_page_with_activity_left_never_declares_the_run_ended(self):
        sessions = FakeSessions()
        sessions.seals["pi-a"] = {"verdict": "exited", "cause": "exit"}
        wire = self.wire(sessions)
        self.transcripts._catalog.page = 20
        self.transcripts._catalog.activities[FILE] = [
            {"entryId": f"m{index:02d}", "kind": "tool_call", "text": "ls"}
            for index in range(21)]
        plan = wire.wait_plan(None, WAIT, {"name": "pi-a", "cursor":
                                     {"name": "pi-a", "activity": None,
                                      "stateSeq": 3}})
        reply, _wake = plan["probe"](False)
        self.assertEqual(reply["status"], "ok")
        self.assertTrue(reply["more"])
        self.assertNotIn("ended", [event["type"] for event in reply["events"]])
        plan = wire.wait_plan(None, WAIT, {"name": "pi-a",
                                     "cursor": reply["cursor"]})
        page, _wake = plan["probe"](False)
        self.assertEqual(page["status"], "ended")
        self.assertEqual(page["events"][-1], {"type": "ended",
                                               "reason": "exit"})

    def test_an_entry_too_large_for_the_page_never_hides_the_ending(self):
        sessions = FakeSessions()
        sessions.seals["pi-a"] = {"verdict": "exited", "cause": "exit"}
        wire = self.wire(sessions, comms_feed_page_bytes=200)
        self.transcripts._catalog.activities[FILE] = [
            {"entryId": "m00", "kind": "tool_call", "text": "x" * 500},
            {"entryId": "m01", "kind": "tool_call", "text": "ls"}]
        plan = wire.wait_plan(None, WAIT, {"name": "pi-a", "cursor":
                                     {"name": "pi-a", "activity": None,
                                      "stateSeq": 3}})
        reply, _wake = plan["probe"](False)
        # The entry no page could carry still names itself and moves the
        # cursor, and the same page drains the rest and ends.
        self.assertEqual(reply["events"][0]["entryId"], "m00")
        self.assertTrue(reply["events"][0].get("elided"))
        self.assertEqual(reply["cursor"]["activity"], "m01")
        self.assertEqual(reply["status"], "ended")

    def test_an_entry_moves_whole_so_its_tool_call_is_never_lost(self):
        wire = self.wire(comms_feed_page_bytes=560)
        self.transcripts._catalog.activities[FILE] = [
            {"entryId": "m1", "kind": "assistant", "text": "a" * 200},
            {"entryId": "m1", "kind": "tool_call", "text": "b" * 200},
            {"entryId": "m2", "kind": "user", "text": "go"}]
        plan = wire.wait_plan(None, WAIT, {"name": "pi-a",
                                     "cursor": self.held(3)})
        reply, _wake = plan["probe"](False)
        # The reply and the tool call it carried are one entry: the page
        # takes both or neither, and the cursor never names half of one.
        self.assertEqual([event["kind"] for event in reply["events"]],
                         ["assistant", "tool_call"])
        self.assertEqual(reply["cursor"]["activity"], "m1")
        self.assertTrue(reply["more"])
        plan = wire.wait_plan(None, WAIT, {"name": "pi-a",
                                     "cursor": reply["cursor"]})
        page, _wake = plan["probe"](False)
        self.assertEqual([event["kind"] for event in page["events"]],
                         ["user"])
        self.assertFalse(page["more"])

    def test_entries_with_nothing_to_report_never_pin_the_cursor(self):
        wire = self.wire()
        self.transcripts._catalog.page = 20
        self.transcripts._catalog.activities[FILE] = [
            {"entryId": f"n{index:02d}", "kind": None}
            for index in range(25)] + [
            {"entryId": "n99", "kind": "user", "text": "go"}]
        plan = wire.wait_plan(None, WAIT, {"name": "pi-a",
                                     "cursor": self.held(3)})
        reply, _wake = plan["probe"](False)
        # An empty page that moved the cursor is news: it answers instead
        # of polling to the hold's bound.
        self.assertEqual(reply["status"], "ok")
        self.assertEqual(reply["events"], [])
        self.assertTrue(reply["more"])
        self.assertEqual(reply["cursor"]["activity"], "n19")
        plan = wire.wait_plan(None, WAIT, {"name": "pi-a",
                                     "cursor": reply["cursor"]})
        page, _wake = plan["probe"](False)
        self.assertEqual([event["text"] for event in page["events"]],
                         ["go"])

    def test_activity_is_read_from_the_conversation(self):
        wire = self.wire()
        self.transcripts._catalog.activities[FILE] = [
            {"entryId": "m1", "kind": "tool_call", "text": "ls"},
        ]
        plan = wire.wait_plan(None, WAIT, {"name": "pi-a",
                                     "cursor": self.held(3)})
        reply, _wake = plan["probe"](False)
        self.assertEqual(reply["events"], [
            {"type": "activity", "entryId": "m1", "kind": "tool_call",
             "text": "ls"}])
        self.assertEqual(reply["cursor"]["activity"], "m1")

    def test_a_vanished_cursor_reads_the_new_conversation_from_its_start(self):
        wire = self.wire()
        self.transcripts._catalog.activities[FILE] = [
            {"entryId": "m1", "kind": "tool_call", "text": "ls"}]
        cursor = {"name": "pi-a", "activity": "gone", "stateSeq": 3}
        plan = wire.wait_plan(None, WAIT, {"name": "pi-a", "cursor": cursor})
        reply, _wake = plan["probe"](False)
        self.assertEqual(reply["events"][0], {"type": "activity",
                                              "kind": "gap"})
        self.assertEqual(reply["cursor"]["activity"], "m1")

    def test_a_session_without_a_conversation_waits_on_its_state_alone(self):
        sessions = FakeSessions()
        sessions.live["pi-z"] = {"id": "k-z", "file": None}
        wire = self.wire(sessions)
        plan = wire.wait_plan(None, WAIT, {"name": "pi-z",
                                     "cursor": {"name": "pi-z",
                                                "stateSeq": 2}})
        reply, wake = plan["probe"](False)
        self.assertIsNone(wake)
        self.assertEqual(reply["events"], [{"type": "state",
                                            "state": "busy", "seq": 3}])
        self.assertEqual([event for event in self.transcripts._catalog.asked
                          if event[0] in ("head", "activity")], [])

    def test_a_page_never_outgrows_its_byte_budget(self):
        wire = self.wire(comms_feed_page_bytes=900)
        self.transcripts._catalog.activities[FILE] = [
            {"entryId": f"m{index}", "kind": "tool_call", "text": "y" * 200}
            for index in range(10)]
        plan = wire.wait_plan(None, WAIT, {"name": "pi-a",
                                     "cursor": self.held(3)})
        reply, _wake = plan["probe"](False)
        self.assertLessEqual(len(reply["events"]), 4)
        self.assertTrue(reply["more"])
        self.assertLess(reply["cursor"]["activity"], "m9")

    def test_a_wait_on_a_session_that_left_ends_instead_of_failing(self):
        wire = self.wire(FakeSessions())
        plan = wire.wait_plan(None, WAIT, {"name": "pi-a", "cursor":
                                     {"name": "pi-a"}})
        self.sessions.live.clear()
        reply, _wake = plan["probe"](False)
        self.assertEqual(reply["status"], "ended")
        self.assertEqual(reply["events"], [{"type": "ended",
                                           "reason": "gone"}])

    def test_an_unknown_session_is_refused_before_any_hold(self):
        self.refused(self.wire().wait_plan, None, WAIT, {"name": "nope"})

    def test_a_cursor_belongs_to_one_session(self):
        wire = self.wire()
        self.refused(wire.wait_plan, None, WAIT, {
            "name": "pi-a", "cursor": {"name": "pi-b"}})

    def test_a_malformed_cursor_is_refused(self):
        wire = self.wire()
        self.refused(wire.wait_plan, None, WAIT, {
            "name": "pi-a", "cursor": {"name": "pi-a", "stateSeq": -1}})
        self.refused(wire.wait_plan, None, WAIT, {
            "name": "pi-a", "cursor": {"name": "pi-a", "activity": 4}})

    def test_a_page_s_own_cursor_can_be_fed_back(self):
        wire = self.wire()
        self.transcripts._catalog.activities[FILE] = [
            {"entryId": "m1", "kind": "tool_call", "text": "ls"}]
        _plan, page, _wake = self.page(wire, {"name": "pi-a"})
        self.assertEqual(page["cursor"]["activity"], "m1")
        plan = wire.wait_plan(None, WAIT, {"name": "pi-a",
                                     "cursor": page["cursor"]})
        reply, _wake = plan["probe"](True)
        self.assertIsNotNone(reply)
        self.assertEqual(reply["events"], [])
        self.assertEqual(reply["status"], "timed-out")

    def test_a_hold_is_clamped_to_the_advertised_maximum(self):
        wire = self.wire(comms_wait_max=0.5)
        cursor = {"name": "pi-a"}
        plan = wire.wait_plan(None, WAIT, {"name": "pi-a", "cursor": cursor,
                                     "timeoutMs": 600000})
        self.assertEqual(plan["timeout"], 0.5)

    def test_the_page_budget_never_outgrows_the_reply_frame(self):
        self.assertEqual(config(frame_bytes=2048, comms_payload_bytes=256,
                                comms_frame_margin=512).feed_page_bytes,
                         1536)
        self.assertEqual(config().feed_page_bytes, 16384)


class ObserveTests(WireCase):

    def setUp(self):
        self.subject = self.wire()

    def observe(self, params, expired=False):
        plan = self.subject.wait_plan(None, OBSERVE, params)
        reply, wake = plan["probe"](expired)
        return plan, reply, wake

    def held(self, target=1, generation="g1", seq=3, run=1):
        return {"version": 2, "nodeId": "node-a", "name": "pi-a",
                "generation": generation, "targetRun": target, "run": run,
                "seq": seq}

    def test_a_peer_that_never_ran_is_held_until_it_does(self):
        self.sessions.snapshot.update(state="idle", run=0, seq=0)
        plan, reply, wake = self.observe({"name": "pi-a"})
        # Nothing has happened yet: the hold is for the first run.
        self.assertIsNone(reply)
        self.assertIsNone(wake)
        self.assertEqual(plan["key"], wait_key("k-a"))
        _plan, reply, _wake = self.observe({"name": "pi-a"}, expired=True)
        self.assertEqual(reply["status"], "timed-out")
        self.assertEqual(reply["reason"], "not-started")
        self.assertFalse(reply["started"])

    def test_a_run_that_already_completed_answers_settled_at_once(self):
        self.sessions.snapshot.update(
            state="idle", run=1, seq=5, completedRun=1,
            completion={"run": 1, "seq": 5, "aborted": False})
        _plan, reply, wake = self.observe({"name": "pi-a"})
        self.assertIsNone(wake)
        self.assertEqual(reply["status"], "ok")
        self.assertEqual(reply["outcome"], "settled")
        self.assertTrue(reply["started"])
        self.assertEqual(reply["cursor"],
                         {"version": 2, "nodeId": "node-a", "name": "pi-a",
                          "generation": "g1", "targetRun": 1, "run": 1,
                          "seq": 5})

    def test_an_interrupted_run_answers_aborted(self):
        self.sessions.snapshot.update(
            state="idle", run=2, completedRun=2,
            completion={"run": 2, "seq": 9, "aborted": True})
        _plan, reply, _wake = self.observe({"name": "pi-a"})
        self.assertEqual(reply["outcome"], "aborted")

    def test_a_reload_is_reported_without_fabricating_a_settlement(self):
        self.sessions.snapshot.update(state="idle", origin="reload", run=1,
                                      seq=6)
        _plan, reply, _wake = self.observe({"name": "pi-a"})
        self.assertEqual(reply["state"], "idle")
        self.assertEqual(reply["origin"], "reload")
        self.assertNotIn("outcome", reply)

    def test_waiting_is_not_a_settlement(self):
        self.sessions.snapshot.update(state="waiting", run=1, seq=4)
        _plan, reply, _wake = self.observe({"name": "pi-a"})
        self.assertEqual(reply["state"], "waiting")
        self.assertNotIn("outcome", reply)

    def test_a_cursor_holds_until_the_run_moves(self):
        self.sessions.snapshot.update(state="busy", run=1, seq=3)
        _plan, reply, wake = self.observe({"name": "pi-a",
                                           "cursor": self.held()})
        self.assertIsNone(reply)
        self.assertIsNone(wake)
        _plan, reply, _wake = self.observe({"name": "pi-a",
                                            "cursor": self.held()},
                                           expired=True)
        self.assertEqual(reply["status"], "timed-out")
        self.assertTrue(reply["started"])

    def test_a_state_move_answers_a_hold(self):
        self.sessions.snapshot.update(state="busy", run=2, seq=8)
        _plan, reply, _wake = self.observe({"name": "pi-a",
                                            "cursor": self.held()})
        self.assertEqual(reply["status"], "ok")
        self.assertEqual(reply["cursor"]["seq"], 8)

    def test_a_run_that_begins_at_sequence_zero_is_news(self):
        self.sessions.snapshot.update(state="busy", run=1, seq=0)
        _plan, reply, _wake = self.observe({"name": "pi-a",
                                            "cursor": self.held(
                                                run=0, seq=0, target=1)})
        self.assertEqual(reply["state"], "busy")
        self.assertEqual(reply["cursor"]["run"], 1)

    def test_a_settled_target_answers_its_cursor(self):
        self.sessions.snapshot.update(
            state="idle", run=1, seq=5, completedRun=1,
            completion={"run": 1, "seq": 5, "aborted": False})
        _plan, reply, _wake = self.observe({"name": "pi-a",
                                            "cursor": self.held(seq=3)})
        self.assertEqual(reply["outcome"], "settled")

    def test_a_cursor_older_than_the_retained_completion_expires(self):
        self.sessions.snapshot.update(
            state="busy", run=3, completedRun=3,
            completion={"run": 3, "seq": 9, "aborted": False})
        _plan, reply, _wake = self.observe({"name": "pi-a",
                                            "cursor": self.held(target=1)})
        # The process may still be running: expired evidence is never an
        # ending, and it must not be attributed to the older run.
        self.assertEqual(reply["status"], "cursor-expired")
        self.assertEqual(reply["reason"], "cursor-expired")

    def test_a_sealed_run_answers_its_own_verdict(self):
        self.sessions.snapshot.update(
            state="busy", run=1,
            ended={"verdict": "died-mid-run", "cause": "signal",
                   "signal": "SIGKILL", "exit": -9})
        _plan, reply, _wake = self.observe({"name": "pi-a",
                                            "cursor": self.held()})
        self.assertEqual(reply["status"], "ended")
        self.assertEqual(reply["reason"], "signal")
        self.assertEqual(reply["verdict"], "died-mid-run")
        self.assertEqual(reply["exit"], -9)

    def test_a_replacement_generation_ends_the_original_wait(self):
        self.sessions.snapshot.update(state="busy", run=1, seq=3)
        plan, reply, _wake = self.observe({"name": "pi-a",
                                          "cursor": self.held()})
        self.assertIsNone(reply)
        self.sessions.snapshot.update(
            generation="g2", run=1, state="idle", seq=4,
            completedRun=1,
            completion={"run": 1, "seq": 4, "aborted": False},
            ended={"verdict": "stopped", "cause": "daemon"})
        reply, _wake = plan["probe"](True)
        self.assertEqual(reply["status"], "ended")
        self.assertEqual(reply["reason"], "replaced")
        # The successor's settlement, seal and cursor are not this run's.
        self.assertNotIn("outcome", reply)
        self.assertNotIn("verdict", reply)
        self.assertEqual(reply["cursor"], self.held())

    def test_a_cursorless_wait_keeps_its_generation_when_the_name_moves(self):
        self.sessions.snapshot.update(state="idle", run=0, seq=0)
        plan, reply, _wake = self.observe({"name": "pi-a"})
        self.assertIsNone(reply)
        self.sessions.snapshot.update(generation="g2", state="idle", run=1,
                                      seq=2, completedRun=1,
                                      completion={"run": 1, "seq": 2,
                                                  "aborted": False})
        page, _wake = plan["probe"](True)
        self.assertEqual(page["status"], "ended")
        self.assertEqual(page["reason"], "replaced")
        self.assertNotIn("outcome", page)

    def test_a_continuation_after_removal_ends_as_gone(self):
        self.sessions.snapshot.update(state="busy", run=1, seq=3)
        cursor = self.held()
        self.sessions.live.clear()
        plan = self.subject.wait_plan(None, OBSERVE,
                                      {"name": "pi-a", "cursor": cursor})
        self.assertEqual(plan["timeout"], 0.0)
        reply, _wake = plan["probe"](False)
        self.assertEqual(reply["status"], "ended")
        self.assertEqual(reply["reason"], "gone")
        self.assertTrue(reply["started"])
        self.assertEqual(reply["cursor"], cursor)

    def test_gone_with_an_unstarted_target_is_reported_as_unstarted(self):
        self.sessions.live.clear()
        cursor = {"version": 2, "nodeId": "node-a", "name": "pi-a",
                  "generation": "g1", "targetRun": 2, "run": 1, "seq": 3}
        plan = self.subject.wait_plan(None, OBSERVE,
                                      {"name": "pi-a", "cursor": cursor})
        reply, _wake = plan["probe"](False)
        self.assertFalse(reply["started"])

    def test_an_unknown_session_is_refused_before_any_hold(self):
        self.refused(self.subject.wait_plan, None, OBSERVE, {"name": "nope"})

    def test_a_continuation_after_replacement_keeps_its_generation(self):
        cursor = self.held(generation="g1", target=1, run=1, seq=3)
        self.sessions.snapshot.update(
            generation="g2", state="idle", run=1, seq=5,
            completedRun=1,
            completion={"run": 1, "seq": 5, "aborted": False})
        _plan, reply, _wake = self.observe({"name": "pi-a",
                                            "cursor": cursor})
        # The successor settled its own run 1; that is not this run's.
        self.assertEqual(reply["status"], "ended")
        self.assertEqual(reply["reason"], "replaced")
        self.assertEqual(reply["cursor"], cursor)
        for field in ("state", "origin", "outcome", "verdict", "signal",
                      "exit"):
            self.assertNotIn(field, reply)

    def test_a_continuation_after_replacement_is_never_the_successor(self):
        cursor = self.held(generation="g1", target=1, run=1, seq=3)
        self.sessions.snapshot.update(
            generation="g2", state="busy", run=3, seq=1,
            ended={"verdict": "died-mid-run", "cause": "signal"})
        _plan, reply, _wake = self.observe({"name": "pi-a",
                                            "cursor": cursor})
        self.assertEqual(reply["reason"], "replaced")
        self.assertNotIn("verdict", reply)
        self.assertEqual(reply["cursor"], cursor)

    def test_an_abbreviated_name_continuation_ends_when_the_name_leaves(
            self):
        self.sessions.live["pi-worker"] = {"id": "k-w"}
        self.sessions.snapshot.update(name="pi-worker", state="busy",
                                      run=1, seq=3)
        cursor = dict(self.held(), name="pi-worker")
        self.sessions.live.pop("pi-worker")
        plan = self.subject.wait_plan(None, OBSERVE,
                                      {"name": "worker", "cursor": cursor})
        reply, _wake = plan["probe"](False)
        self.assertEqual(reply["status"], "ended")
        self.assertEqual(reply["reason"], "gone")
        self.assertEqual(reply["name"], "pi-worker")


    def test_a_cursor_of_another_node_is_refused(self):
        cursor = dict(self.held(), nodeId="another-node")
        self.refused(self.subject.wait_plan, None, OBSERVE,
                     {"name": "pi-a", "cursor": cursor})

    def test_an_unsupported_cursor_version_is_refused(self):
        cursor = dict(self.held(), version=1)
        self.refused(self.subject.wait_plan, None, OBSERVE,
                     {"name": "pi-a", "cursor": cursor})

    def test_a_target_too_far_ahead_is_refused(self):
        cursor = self.held(target=5, run=1)
        self.refused(self.subject.wait_plan, None, OBSERVE,
                     {"name": "pi-a", "cursor": cursor})

    def test_a_cursor_ahead_of_the_record_is_refused(self):
        self.sessions.snapshot.update(state="busy", run=1, seq=3)
        cursor = self.held(seq=9)
        self.refused(self.subject.wait_plan, None, OBSERVE,
                     {"name": "pi-a", "cursor": cursor})

    def test_a_cursor_belongs_to_one_session(self):
        self.refused(self.subject.wait_plan, None, OBSERVE,
                     {"name": "pi-a", "cursor": dict(self.held(),
                                                     name="pi-b")})

    def test_a_malformed_cursor_is_refused(self):
        for cursor in ({"name": "pi-a"},
                       dict(self.held(), targetRun=0, run=0),
                       dict(self.held(), run=-1),
                       dict(self.held(), seq="x")):
            with self.subTest(cursor=cursor):
                self.refused(self.subject.wait_plan, None, OBSERVE,
                             {"name": "pi-a", "cursor": cursor})

    def test_an_abbreviated_name_returns_a_reusable_cursor(self):
        self.sessions.live["pi-worker"] = {"id": "k-w"}
        self.sessions.snapshot.update(state="idle", run=1, seq=2,
                                      completedRun=1,
                                      completion={"run": 1, "seq": 2,
                                                  "aborted": False})
        self.sessions.snapshot["name"] = "pi-worker"
        plan = self.subject.wait_plan(None, OBSERVE, {"name": "worker"})
        reply, _wake = plan["probe"](False)
        self.assertEqual(reply["name"], "pi-worker")
        follow = self.subject.wait_plan(None, OBSERVE,
                                        {"name": "worker",
                                         "cursor": reply["cursor"]})
        self.assertEqual(follow["timeout"], config().comms_wait_max)

    def test_a_hold_is_clamped_to_the_advertised_maximum(self):
        self.subject = self.wire(comms_wait_max=0.5)
        plan = self.subject.wait_plan(None, OBSERVE,
                                      {"name": "pi-a", "timeoutMs": 600000})
        self.assertEqual(plan["timeout"], 0.5)

    def test_input_cursor_names_the_run_the_text_is_expected_to_start(self):
        self.sessions.snapshot.update(state="idle", run=2, seq=7)
        answer = self.subject.input(None, {"name": "pi-a", "text": "go\r",
                                           "cursorVersion": 2})
        self.assertEqual(answer["cursor"],
                         {"version": 2, "nodeId": "node-a", "name": "pi-a",
                          "generation": "g1", "targetRun": 3, "run": 2,
                          "seq": 7})
        # The cursor it handed out is one an observation accepts.
        plan = self.subject.wait_plan(None, OBSERVE,
                                      {"name": "pi-a",
                                       "cursor": answer["cursor"]})
        self.assertEqual(plan["timeout"], config().comms_wait_max)

    def test_the_legacy_input_cursor_is_still_a_transcript_cursor(self):
        wire = self.subject
        self.transcripts._catalog.activities[FILE] = [
            {"entryId": "m1", "kind": "tool_call", "text": "ls"}]
        answer = wire.input(None, {"name": "pi-a", "text": "go\r"})
        self.assertEqual(answer["cursor"], {"name": "pi-a", "stateSeq": None,
                                            "activity": "m1"})

    def test_an_unsupported_input_cursor_version_is_refused(self):
        self.refused(self.subject.input, None,
                     {"name": "pi-a", "text": "x", "cursorVersion": 3})


class StoreWire:
    """The sessions domain reduced to the run evidence an observation asks."""

    def __init__(self, store):
        self._store = store

    def wait_snapshot(self, name):
        return self._store.wait_snapshot(name)

    def key(self, name):
        record = self._store.get(name)
        return record.id if record is not None and record.live() else None


class RecordingWait:
    """A connection stand-in that records how its wait ended."""

    def __init__(self):
        self._lock = threading.Lock()
        self.completed = []

    def complete(self, request_id, result):
        with self._lock:
            self.completed.append((request_id, result))

    def refuse(self, request_id, code, message):
        with self._lock:
            self.completed.append((request_id, {"error": message}))


class ObservationPathTests(unittest.TestCase):
    """One publish, its wakeup and its observation, over the real store."""

    def setUp(self):
        self.base = tempfile.mkdtemp(prefix="pi-observe-",
                                     dir=host_scratch())
        self.addCleanup(shutil.rmtree, self.base, True)
        self.config = ServiceConfig(settle_grace=0.5, cancel_grace=0.2)
        self.store = SessionStore(os.path.join(self.base, "sessions.json"),
                                  os.path.join(self.base, "runs"),
                                  self.config)
        self.record, _created = self.store.reserve(
            "pi-a", self.base, ["sh", "-c", "true"], 80, 24, None, None,
            ["sh"], {"instance": "i-1", "boot": "b-1", "pid": os.getpid(),
                     "start": "t-1"})
        self.wire = SessionWire(StoreWire(self.store), None, self.config,
                                "node-a")
        self.registry = WaitRegistry(self.config)
        self.registry.start()
        self.addCleanup(self.registry.stop)
        self.store.set_change_listener(
            lambda key: self.registry.signal({wait_key(key)}))
        self.session = RecordingWait()

    def until(self, predicate, timeout=5.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if predicate():
                return True
            time.sleep(0.01)
        return predicate()

    def begin(self, params):
        plan = self.wire.wait_plan(None, OBSERVE, params)
        self.registry.begin(self.session, "w1", plan["key"], plan["probe"],
                            plan["timeout"])
        return plan

    def test_a_run_that_begins_ends_and_settles_is_followed(self):
        self.begin({"name": "pi-a"})
        self.assertEqual(self.registry.pending(), 1)
        self.store.publish("pi-a", "busy", 1)
        self.assertTrue(self.until(lambda: self.session.completed))
        started = self.session.completed[0][1]
        self.assertEqual(started["state"], "busy")
        self.assertTrue(started["started"])
        self.session.completed.clear()
        self.begin({"name": "pi-a", "cursor": started["cursor"]})
        self.store.publish("pi-a", "idle", 2, None, None, None, None,
                           "settled")
        self.assertTrue(self.until(lambda: self.session.completed))
        settled = self.session.completed[0][1]
        self.assertEqual(settled["outcome"], "settled")
        self.assertEqual(settled["status"], "ok")

    def test_a_reload_is_reported_and_never_settles_the_run(self):
        self.store.publish("pi-a", "busy", 1)
        page = self.wire.wait_plan(None, OBSERVE, {"name": "pi-a"})
        reply, _wake = page["probe"](False)
        self.session.completed.clear()
        self.begin({"name": "pi-a", "cursor": reply["cursor"]})
        self.store.publish("pi-a", "idle", 2, None, None, None, None,
                           "reload")
        self.assertTrue(self.until(lambda: self.session.completed))
        answer = self.session.completed[0][1]
        self.assertEqual(answer["origin"], "reload")
        self.assertNotIn("outcome", answer)
        self.assertIsNone(self.store.run_state("pi-a")["completion"])

    def test_a_settled_run_that_started_another_still_answers_first(self):
        self.store.publish("pi-a", "busy", 1)
        page = self.wire.wait_plan(None, OBSERVE, {"name": "pi-a"})
        reply, _wake = page["probe"](False)
        self.store.publish("pi-a", "idle", 2, None, None, None, None,
                           "settled")
        self.store.publish("pi-a", "busy", 3)
        self.session.completed.clear()
        self.begin({"name": "pi-a", "cursor": reply["cursor"]})
        self.assertTrue(self.until(lambda: self.session.completed))
        answer = self.session.completed[0][1]
        self.assertEqual(answer["outcome"], "settled")
        self.assertEqual(answer["cursor"]["targetRun"], 1)

    def test_a_finished_name_answers_its_own_seal(self):
        cursor = self.wire._run_cursor(self.store.wait_snapshot("pi-a"), 1)
        self.begin({"name": "pi-a", "cursor": cursor})
        self.store.finish(self.record.id, "stop", 0)
        self.assertTrue(self.until(lambda: self.session.completed))
        answer = self.session.completed[0][1]
        # A stopped run reports how it stopped, and the cursor it leaves
        # still names the run that ended.
        self.assertEqual(answer["status"], "ended")
        self.assertEqual(answer["reason"], "daemon")
        self.assertEqual(answer["verdict"], "stopped")
        self.assertEqual(answer["cursor"]["targetRun"], 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
