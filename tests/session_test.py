#!/usr/bin/env python3
"""The sessions domain: run verdicts, durable records, the relay and a real
hosted session end to end. Zero dependencies (stdlib only)."""

import hashlib
import io
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(REPO, "pi", "lib"))

import isolation

# Every root this module probes belongs to its own scratch tree, never
# the host's live daemon.
ISOLATION = isolation.ScratchEnvironment()
ISOLATION.apply()

from pi_daemon.config import ServiceConfig
from pi_daemon.application import DaemonApplication
from pi_daemon.sessions.carry import SessionCarry
from pi_daemon.sessions.error import SessionError
from pi_daemon.sessions.handover import SessionHandover
from pi_daemon.sessions.identity import ProcessIdentity
from pi_daemon.sessions.maintenance import SessionMaintenance
from pi_daemon.sessions.gc_reaper import GcReaper, load_request
from pi_daemon.sessions.model import SessionRecord
from pi_daemon.sessions.operations import SessionOperations
from pi_daemon.sessions.pi_command import PiCommand
from pi_daemon.sessions.pty_backend import PosixPtyBackend
from pi_daemon.sessions.pty_child import set_winsize
from pi_daemon.sessions.reload import SessionReload
from pi_daemon.sessions.relay import SessionRelay, stepped_size
from pi_daemon.sessions.shared_size import SharedSize
from pi_daemon.sessions.runner import SessionRunner
from pi_daemon.sessions.run_outcome import RunOutcome
from pi_daemon.sessions.service import SessionService
from pi_daemon.sessions.store import SessionStore
from pi_daemon.transport.control_action import ControlAction

SCRATCH = tempfile.mkdtemp(prefix="pi-sessions-")


def tearDownModule():
    ISOLATION.cleanup()
    shutil.rmtree(SCRATCH, ignore_errors=True)


def roots():
    base = tempfile.mkdtemp(dir=SCRATCH)
    state, runtime = os.path.join(base, "state"), os.path.join(base, "run")
    os.makedirs(state)
    os.makedirs(runtime)
    return state, runtime


def store_for(base):
    state, runtime = base
    config = ServiceConfig()
    store = SessionStore(os.path.join(state, "sessions.json"),
                         os.path.join(state, "runs"), config)
    os.makedirs(os.path.join(state, "runs"), exist_ok=True)
    return store.load(), config


def owner(instance="i-1"):
    return {"instance": instance, "pid": os.getpid(), "boot": "b",
            "start": "s"}


def reserve(store, name="pi-a", file=None):
    record, created = store.reserve(
        name, "/tmp", ["sh", "-c", "true"], 80, 24, None, file, ["sh"], owner())
    return record, created


class OutcomeTests(unittest.TestCase):
    def seal(self, state="idle", published=True, reason="exit", code=0,
             aborted=False):
        record = {"aborted": aborted}
        return RunOutcome.seal(record, state, published, reason, code, 1.0)

    def test_the_daemon_stopping_outranks_a_signal(self):
        sealed = self.seal("busy", True, "shutdown", -9)
        self.assertEqual(sealed["verdict"], "daemon-stopped")
        self.assertEqual(sealed["cause"], "daemon")

    def test_a_stop_is_a_stop(self):
        self.assertEqual(self.seal("busy", True, "stop", None)["verdict"],
                         "stopped")

    def test_a_reload_death_is_named(self):
        self.assertEqual(self.seal("busy", True, "reload", -15)["verdict"],
                         "reload-death")

    def test_a_signal_mid_run_names_the_signal(self):
        sealed = self.seal("busy", True, "exit", -9)
        self.assertEqual((sealed["verdict"], sealed["signal"]),
                         ("died-mid-run", "SIGKILL"))

    def test_a_clean_exit_mid_run_is_still_a_death(self):
        self.assertEqual(self.seal("waiting", True)["verdict"],
                         "exited-mid-run")

    def test_a_crash_at_the_prompt(self):
        sealed = self.seal("idle", True, "exit", -11)
        self.assertEqual((sealed["verdict"], sealed["signal"]),
                         ("crashed-at-prompt", "SIGSEGV"))

    def test_an_aborted_run(self):
        self.assertEqual(self.seal(aborted=True)["verdict"], "run-aborted")

    def test_a_settled_run_has_no_cause(self):
        sealed = self.seal()
        self.assertEqual((sealed["verdict"], sealed["cause"]),
                         ("settled", None))

    def test_a_run_that_never_announced_is_unknown(self):
        self.assertEqual(self.seal(published=False)["verdict"], "unknown")

    def test_a_lost_run(self):
        self.assertEqual(self.seal("busy", True, "lost", None)["verdict"],
                         "lost-mid-run")
        self.assertEqual(self.seal("idle", True, "lost", None)["verdict"],
                         "lost-at-prompt")

    def test_an_abnormal_consented_reap_is_not_settled(self):
        crashed = self.seal("idle", True, "reap", -9)
        self.assertEqual((crashed["verdict"], crashed["cause"],
                          crashed["signal"]),
                         ("crashed-at-prompt", "signal", "SIGKILL"))
        died = self.seal("busy", True, "reap", 1)
        self.assertEqual((died["verdict"], died["cause"]),
                         ("died-mid-run", "exit"))
        self.assertNotEqual(self.seal("idle", True, "reap", None)["verdict"],
                            "settled", "an unobserved exit proves nothing")


class IdentityTests(unittest.TestCase):
    def test_a_live_process_matches_itself(self):
        identity = ProcessIdentity.current(os.getpid())
        self.assertEqual(identity.classify(identity), ProcessIdentity.SAME)

    def test_a_boot_change_is_a_different_process(self):
        expected = ProcessIdentity(os.getpid(), "b1", "1")
        self.assertEqual(ProcessIdentity(os.getpid(), "b2", "1")
                         .classify(expected), ProcessIdentity.GONE)

    def test_a_start_tick_change_is_a_recycled_pid(self):
        expected = ProcessIdentity(os.getpid(), "b", "1")
        self.assertEqual(ProcessIdentity(os.getpid(), "b", "2")
                         .classify(expected), ProcessIdentity.GONE)

    def test_an_unrecorded_start_tick_cannot_be_proven(self):
        boot = ProcessIdentity.current(os.getpid()).boot
        expected = ProcessIdentity(os.getpid(), boot, None)
        self.assertEqual(ProcessIdentity.current(os.getpid())
                         .classify(expected), ProcessIdentity.UNKNOWN)

    def test_a_missing_pid_is_gone(self):
        self.assertEqual(ProcessIdentity(0).classify(ProcessIdentity(0)),
                         ProcessIdentity.GONE)


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.base = roots()
        self.store, self.config = store_for(self.base)

    def test_a_live_name_replays_instead_of_reserving(self):
        first, created = reserve(self.store)
        self.assertTrue(created)
        second, again = reserve(self.store)
        self.assertFalse(again)
        self.assertEqual(first.id, second.id)

    def test_an_exited_name_is_reserved_again_with_a_new_generation(self):
        first, _ = reserve(self.store)
        self.store.finish(first.id, "stop", 0)
        second, created = reserve(self.store)
        self.assertTrue(created)
        self.assertNotEqual(first.id, second.id)
        self.assertNotEqual(first.generation, second.generation)

    def test_a_revive_drops_the_run_state_it_replaced(self):
        first, _ = reserve(self.store)
        self.store.finish(first.id, "exit", 0)
        second, created = reserve(self.store)
        self.assertTrue(created)
        self.store.mark_started(second.id, os.getpid(),
                                ProcessIdentity.current(os.getpid()))
        self.assertIsNone(self.store._run_states.get(first.id))
        self.assertFalse(os.path.exists(
            os.path.join(self.base[0], "runs", first.id + ".json")))
        history = self.store.run_state("pi-a")["history"]
        self.assertEqual(len(history), 1)
        self.assertEqual(history[0]["exit"], 0)

    def test_a_failed_start_keeps_the_run_state_a_rollback_needs(self) -> None:
        first, _ = reserve(self.store)
        self.store.finish(first.id, "exit", 0)
        second, created = reserve(self.store)
        self.assertTrue(created)
        with mock.patch.object(
            self.store, "_write_document", side_effect=OSError("disk full")
        ):
            with self.assertRaises(OSError):
                self.store.mark_started(second.id, os.getpid(),
                                        ProcessIdentity.current(os.getpid()))
        self.assertIn(first.id, self.store._run_states)
        self.assertTrue(os.path.exists(
            os.path.join(self.base[0], "runs", first.id + ".json")))
        self.assertIn(second.id, self.store._displaced)

    def test_a_generation_is_text_because_a_cursor_carries_it_back(self):
        # The session wire's cursor repeats a run's generation verbatim, so
        # the store must keep issuing text: a number would be refused by the
        # daemon that emitted it (v2.9.161's defect).
        record, _ = reserve(self.store)
        self.assertIsInstance(record.generation, str)

    # -- the store window --------------------------------------------------

    def test_a_stopped_record_past_the_window_goes_with_its_run_state(self):
        old = 1_000_000.0
        record, _ = reserve(self.store)
        self.store.finish(record.id, "exit", 0, now=old)
        later = old + (self.config.gc_idle_hours + 1) * 3600
        self.assertEqual(self.store.prune_expired(now=later), 1)
        self.assertIsNone(self.store.get("pi-a"))
        self.assertFalse(os.path.exists(
            os.path.join(self.base[0], "runs", record.id + ".json")))

    def test_a_stopped_record_inside_the_window_stays(self):
        old = 1_000_000.0
        record, _ = reserve(self.store)
        self.store.finish(record.id, "exit", 0, now=old)
        later = old + (self.config.gc_idle_hours - 1) * 3600
        self.assertEqual(self.store.prune_expired(now=later), 0)
        self.assertIsNotNone(self.store.get("pi-a"))

    def test_a_zero_window_prunes_nothing(self):
        store, _config = store_for(self.base)
        store._config = ServiceConfig(gc_idle_hours=0.0)
        record, _ = reserve(store)
        store.finish(record.id, "exit", 0, now=1.0)
        self.assertEqual(store.prune_expired(now=9e9), 0)

    def test_an_unsealed_run_state_survives_the_window(self):
        old = 1_000_000.0
        record, _ = reserve(self.store)
        self.store.finish(record.id, "exit", 0, now=old)
        self.store._run_states[record.id]["open"] = True
        later = old + (self.config.gc_idle_hours + 1) * 3600
        self.assertEqual(self.store.prune_expired(now=later), 0)

    def test_a_displaced_record_survives_until_its_spawn_lands(self):
        old = 1_000_000.0
        first, _ = reserve(self.store)
        self.store.finish(first.id, "exit", 0, now=old)
        second, created = reserve(self.store)
        self.assertTrue(created)
        later = old + (self.config.gc_idle_hours + 1) * 3600
        self.assertEqual(self.store.prune_expired(now=later), 0)
        self.assertIsNotNone(self.store.get("pi-a"))

    def test_the_newest_backing_of_a_present_conversation_stays(self):
        conversation = os.path.join(self.base[0], "wire.jsonl")
        with open(conversation, "w", encoding="utf-8") as handle:
            handle.write("{}\n")
        old = 1_000_000.0
        first, _ = reserve(self.store, name="pi-a", file=conversation)
        self.store.finish(first.id, "exit", 0, now=old)
        second, _ = reserve(self.store, name="pi-b", file=conversation)
        self.store.finish(second.id, "exit", 0, now=old + 60)
        later = old + (self.config.gc_idle_hours + 2) * 3600
        self.assertEqual(
            self.store.prune_expired(now=later,
                                     preserve_file=os.path.isfile), 1)
        self.assertIsNone(self.store.get("pi-a"))
        self.assertIsNotNone(self.store.get("pi-b"),
                             "the newest backing still proves ownership")

    def test_a_failed_registry_write_rolls_a_prune_back(self):
        old = 1_000_000.0
        record, _ = reserve(self.store)
        self.store.finish(record.id, "exit", 0, now=old)
        later = old + (self.config.gc_idle_hours + 1) * 3600
        with mock.patch.object(self.store, "_write_document",
                               side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                self.store.prune_expired(now=later)
        self.assertIsNotNone(self.store.get("pi-a"))
        self.assertIn(record.id, self.store._run_states)
        self.assertTrue(os.path.exists(
            os.path.join(self.base[0], "runs", record.id + ".json")))

    def test_an_orphaned_closed_run_file_is_reclaimed(self):
        runs = os.path.join(self.base[0], "runs")
        stray = os.path.join(runs, "orphan.json")
        with open(stray, "w", encoding="utf-8") as handle:
            handle.write("{}\n")
        old = time.time() - (self.config.gc_idle_hours + 1) * 3600
        os.utime(stray, (old, old))
        self.store.prune_expired()
        self.assertFalse(os.path.exists(stray))

    def test_a_selector_launch_defers_collection_until_it_names_its_file(self):
        record, _ = reserve(self.store)
        self.store._sessions[record.name].selection_pending = True
        self.store._sessions[record.name].file = None
        removed = self.store.collect_unheld(
            [os.path.join(self.base[0], "wire.jsonl")], lambda files: files)
        self.assertEqual(removed, [],
                         "nothing is collected for a file it may be holding")

    def test_a_canonical_alias_of_a_held_file_is_protected(self):
        held = os.path.join(self.base[0], "wire.jsonl")
        with open(held, "w", encoding="utf-8") as handle:
            handle.write("{}\n")
        record, _ = reserve(self.store, file=held)
        alias = os.path.join(self.base[0], "..", os.path.basename(
            self.base[0]), "wire.jsonl")
        removed = self.store.collect_unheld([alias], lambda files: files)
        self.assertEqual(removed, [],
                         "the same file under another spelling stays")
        self.assertIsNotNone(record)
        self.assertTrue(record.generation)

    def test_a_publish_needs_a_live_session(self):
        record, _ = reserve(self.store)
        self.store.finish(record.id, "stop", 0)
        self.assertFalse(self.store.publish("pi-a", "busy"))

    def test_a_snapshot_leaves_stopped_records_out_unless_asked(self):
        live, _ = reserve(self.store, "pi-a")
        gone, _ = reserve(self.store, "pi-b")
        self.store.finish(gone.id, "exit", 0)
        self.assertEqual([view["name"] for view in self.store.snapshot()],
                         ["pi-a"])
        self.assertEqual(sorted(view["name"]
                                for view in self.store.snapshot(True)),
                         ["pi-a", "pi-b"])
        self.assertEqual(self.store.stopped_count(), 1)
        self.assertEqual(live.name, "pi-a")

    def test_a_view_says_what_the_record_is_meant_to_be_doing(self):
        reserve(self.store, "pi-a")
        view = [v for v in self.store.snapshot(True)
                if v["name"] == "pi-a"][0]
        self.assertIn(view["phase"], ("spawning", "running"))
        self.assertEqual(view["desired"], "running")
        self.assertIn("file", view)

    def test_replace_all_removes_unnamed_runs_and_answers_run_state(self):
        record, _ = reserve(self.store, "pi-a")
        self.store.finish(record.id, "stop", 0)
        reserve(self.store, "pi-b")
        kept = SessionRecord(id="key-c", generation="g", name="pi-c",
                             desired="running", phase="exited",
                             child={"state": "idle"}, created=1.0)
        state = {"v": 1, "state": "busy", "seq": 7, "announced": True,
                 "open": True, "ended": None, "history": []}
        self.store.replace_all([kept], {"key-c": state})
        reloaded, _ = store_for(self.base)
        self.assertIsNone(reloaded.get("pi-a"))
        self.assertIsNone(reloaded.run_state("pi-b"))
        self.assertEqual(reloaded.run_state("pi-c")["seq"], 7)
        self.assertEqual(reloaded.run_state("pi-c")["name"], "pi-c")
        self.assertFalse(os.path.exists(
            os.path.join(self.base[0], "runs", record.id + ".json")))

    def test_an_older_sequence_is_ignored(self):
        reserve(self.store)
        self.assertTrue(self.store.publish("pi-a", "busy", seq=5))
        self.assertFalse(self.store.publish("pi-a", "idle", seq=4))
        self.assertEqual(self.store.run_state("pi-a")["state"], "busy")

    def test_a_publish_from_another_pid_is_ignored(self):
        record, _ = reserve(self.store)
        self.store.mark_started(record.id, os.getpid(),
                                ProcessIdentity.current(os.getpid()))
        self.assertFalse(self.store.publish("pi-a", "busy", pid=os.getpid() + 1))
        self.assertTrue(self.store.publish("pi-a", "busy", pid=os.getpid()))

    def test_a_second_finish_keeps_the_first_seal(self):
        record, _ = reserve(self.store)
        first = self.store.finish(record.id, "stop", 0)
        second = self.store.finish(record.id, "exit", 1)
        self.assertEqual(second, first)
        state = self.store.run_state("pi-a")
        self.assertEqual(state["ended"], first)
        self.assertEqual(state["history"], [])

    def test_recovery_leaves_an_unknown_identity_open(self):
        record, _ = reserve(self.store)
        other = SessionStore(os.path.join(self.base[0], "sessions.json"),
                             os.path.join(self.base[0], "runs"), self.config)
        other.load()
        self.assertEqual(other.recover("i-2", skip=[record.id]), 1)
        self.assertFalse(other.get("pi-a").live())
        self.assertIsNone(other.run_state("pi-a")["ended"])

    def test_an_unsealed_exited_run_holds_its_conversation(self):
        conversation = os.path.join(self.base[0], "wire.jsonl")
        record, _ = reserve(self.store, name="pi-a", file=conversation)
        other = SessionStore(os.path.join(self.base[0], "sessions.json"),
                             os.path.join(self.base[0], "runs"), self.config)
        other.load()
        self.assertEqual(other.recover("i-2", skip=[record.id]), 1)
        self.assertEqual(other.live_files(), set(),
                         "an exited record announces no live run")
        self.assertIn(conversation, other.held_files())
        self.assertEqual(
            other.collect_unheld([conversation], lambda files: files), [])
        # The hold is the record's, not the instance's that read it.
        later = SessionStore(os.path.join(self.base[0], "sessions.json"),
                             os.path.join(self.base[0], "runs"), self.config)
        later.load()
        self.assertIn(conversation, later.held_files())
        self.assertEqual(
            later.collect_unheld([conversation], lambda files: files), [])

    def test_a_recovered_run_releases_the_conversation_it_backed(self):
        conversation = os.path.join(self.base[0], "wire.jsonl")
        reserve(self.store, name="pi-a", file=conversation)
        other = SessionStore(os.path.join(self.base[0], "sessions.json"),
                             os.path.join(self.base[0], "runs"), self.config)
        other.load()
        self.assertEqual(other.recover("i-2"), 1)
        self.assertNotIn(conversation, other.held_files())
        self.assertEqual(
            other.collect_unheld([conversation], lambda files: files),
            [conversation])

    def test_a_busy_transition_counts_a_run_once(self):
        reserve(self.store)
        self.store.publish("pi-a", "busy")
        self.store.publish("pi-a", "waiting")
        self.store.publish("pi-a", "busy")
        self.assertEqual(self.store.run_state("pi-a")["run"], 1)

    def test_only_a_settled_idle_completes_the_run(self):
        reserve(self.store)
        self.store.publish("pi-a", "busy")
        self.store.publish("pi-a", "idle", 1, None, None, None, None,
                          "reload")
        state = self.store.run_state("pi-a")
        self.assertEqual(state["completedRun"], 0)
        self.assertIsNone(state["completion"])
        self.store.publish("pi-a", "idle", 2, None, None, None, None,
                          "settled")
        state = self.store.run_state("pi-a")
        self.assertEqual(state["completedRun"], 1)
        self.assertEqual(state["completion"]["run"], 1)
        self.assertFalse(state["completion"]["aborted"])
        # A later run leaves the completed one's evidence in place: a wait
        # that asked about run 1 still finds its answer while run 2 works.
        self.store.publish("pi-a", "busy", 3)
        state = self.store.run_state("pi-a")
        self.assertEqual(state["run"], 2)
        self.assertEqual(state["completedRun"], 1)

    def test_an_aborted_settle_completes_the_run_as_aborted(self):
        reserve(self.store)
        self.store.publish("pi-a", "busy")
        self.store.publish("pi-a", "idle", 1, None, True, None, None,
                          "settled")
        completion = self.store.run_state("pi-a")["completion"]
        self.assertEqual(completion["run"], 1)
        self.assertTrue(completion["aborted"])

    def test_a_wait_snapshot_names_the_generation_and_its_run(self):
        record, _ = reserve(self.store)
        self.store.publish("pi-a", "busy", 4)
        snapshot = self.store.wait_snapshot("pi-a")
        self.assertEqual(snapshot["key"], record.id)
        self.assertEqual(snapshot["generation"], record.generation)
        self.assertEqual(snapshot["state"], "busy")
        self.assertEqual(snapshot["run"], 1)
        self.assertEqual(snapshot["seq"], 4)
        self.assertEqual(snapshot["completedRun"], 0)
        self.assertIsNone(snapshot["completion"])
        self.assertTrue(snapshot["hosted"])
        self.assertIsNone(self.store.wait_snapshot("pi-nowhere"))

    def test_the_change_listener_hears_every_run_state_move(self):
        heard = []
        self.store.set_change_listener(heard.append)
        record, _ = reserve(self.store)
        self.store.publish("pi-a", "busy")
        self.store.publish("pi-a", "idle", 1, None, None, None, None,
                           "settled")
        self.store.finish(record.id, "stop", 0)
        self.assertEqual(heard, [record.id] * 4)

    def test_a_failing_listener_never_breaks_a_publish(self):
        def broken(key):
            raise RuntimeError(key)

        self.store.set_change_listener(broken)
        reserve(self.store)
        self.assertTrue(self.store.publish("pi-a", "busy"))

    def test_a_duplicate_settlement_keeps_the_first_completion(self):
        reserve(self.store)
        self.store.publish("pi-a", "busy")
        self.store.publish("pi-a", "idle", 1, None, True, None, None,
                           "settled")
        self.store.publish("pi-a", "idle", 2, None, False, None, None,
                           "settled")
        state = self.store.run_state("pi-a")
        self.assertEqual(state["completedRun"], 1)
        self.assertTrue(state["completion"]["aborted"])

    def test_a_publish_from_an_unknown_pid_is_refused(self):
        reserve(self.store)
        for pid in (999999, 0, -1):
            self.assertFalse(self.store.publish("pi-a", "busy", 1, pid,
                                                None, None, None, None))
        self.assertEqual(self.store.run_state("pi-a")["run"], 0)

    def test_one_stamp_names_one_state(self):
        reserve(self.store)
        self.assertTrue(self.store.publish("pi-a", "busy", 1))
        self.assertTrue(self.store.publish("pi-a", "waiting", 2))
        self.assertFalse(self.store.publish("pi-a", "busy", 2))
        self.assertFalse(self.store.publish("pi-a", "busy", 0))
        self.assertTrue(self.store.publish("pi-a", "busy", 3))
        self.assertEqual(self.store.run_state("pi-a")["state"], "busy")

    def test_the_first_publish_at_sequence_zero_is_accepted_once(self):
        reserve(self.store)
        self.assertTrue(self.store.publish("pi-a", "busy", 0))
        self.assertFalse(self.store.publish("pi-a", "waiting", 0))

    def test_a_repeated_stamp_cannot_settle_a_reloaded_run(self):
        reserve(self.store)
        self.store.publish("pi-a", "busy", 1)
        self.store.publish("pi-a", "idle", 2, None, None, None, None,
                           "reload")
        self.assertFalse(self.store.publish("pi-a", "idle", 2, None, None,
                                            None, None, "settled"))
        self.assertIsNone(self.store.run_state("pi-a")["completion"])
        self.assertTrue(self.store.publish("pi-a", "idle", 3, None, None,
                                           None, None, "settled"))
        self.assertEqual(self.store.run_state("pi-a")["completion"]["run"], 1)

    def test_a_later_turn_of_one_state_still_lands(self):
        reserve(self.store)
        self.store.publish("pi-a", "busy", 1, None, None, 1)
        self.assertTrue(self.store.publish("pi-a", "busy", 1, None, None, 2))
        self.assertEqual(self.store.run_state("pi-a")["turn"], 2)

    def test_a_legacy_abort_cannot_contradict_a_completion(self):
        record, _ = reserve(self.store)
        self.store.publish("pi-a", "busy", 1)
        self.store.publish("pi-a", "idle", 2, None, False, None, None,
                           "settled")
        self.store.publish("pi-a", "idle", 3, None, True, None, None, None)
        state = self.store.run_state("pi-a")
        self.assertFalse(state["completion"]["aborted"])
        self.assertFalse(state["aborted"])
        self.assertEqual(self.store.finish(record.id, "exit", 0)["verdict"],
                         "settled")

    def test_a_legacy_abort_of_an_uncompleted_run_still_stands(self):
        record, _ = reserve(self.store)
        self.store.publish("pi-a", "busy", 1)
        self.store.publish("pi-a", "idle", 2, None, True, None, None, None)
        self.assertTrue(self.store.run_state("pi-a")["aborted"])
        self.assertEqual(self.store.finish(record.id, "exit", 0)["verdict"],
                         "run-aborted")

    def test_a_duplicate_settlement_never_turns_a_success_into_an_abort(self):
        record, _ = reserve(self.store)
        self.store.publish("pi-a", "busy", 1)
        self.store.publish("pi-a", "idle", 2, None, False, None, None,
                           "settled")
        self.store.publish("pi-a", "idle", 3, None, True, None, None,
                           "settled")
        state = self.store.run_state("pi-a")
        self.assertFalse(state["completion"]["aborted"])
        self.assertFalse(state["aborted"])
        sealed = self.store.finish(record.id, "exit", 0)
        self.assertEqual(sealed["verdict"], "settled")

    def test_a_finish_seals_the_run_and_keeps_the_record(self):
        record, _ = reserve(self.store)
        self.store.publish("pi-a", "busy")
        sealed = self.store.finish(record.id, "exit", 0)
        self.assertEqual(sealed["verdict"], "exited-mid-run")
        state = self.store.run_state("pi-a")
        self.assertFalse(state["open"])
        self.assertEqual(state["ended"]["verdict"], "exited-mid-run")
        self.assertEqual(self.store.get("pi-a").pid(), 0)

    def test_a_reopen_carries_the_history_forward(self):
        first, _ = reserve(self.store)
        self.store.finish(first.id, "stop", 0)
        reserve(self.store, "pi-a")
        state = self.store.run_state("pi-a")
        self.assertTrue(state["open"])
        self.assertEqual(state["history"][-1]["verdict"], "stopped")
        self.assertIsNone(state["ended"])

    def test_recovery_seals_another_instances_open_run_as_lost(self):
        record, _ = reserve(self.store)
        self.store.publish("pi-a", "busy")
        other = SessionStore(os.path.join(self.base[0], "sessions.json"),
                             os.path.join(self.base[0], "runs"), self.config)
        other.load()
        self.assertEqual(other.recover("i-2"), 1)
        sealed = other.run_state("pi-a")["ended"]
        self.assertEqual(sealed["verdict"], "lost-mid-run")
        self.assertFalse(other.get("pi-a").live())

    def test_a_handoff_survives_a_reload(self):
        reserve(self.store, "pi-a")
        reserve(self.store, "pi-b")
        self.store.set_handoff("pi-a", "pi-b", "/conv.jsonl")
        reloaded = SessionStore(os.path.join(self.base[0], "sessions.json"),
                                os.path.join(self.base[0], "runs"), self.config)
        reloaded.load()
        self.assertEqual(reloaded.handoff("pi-a"),
                         {"name": "pi-b", "file": "/conv.jsonl"})
        reloaded.clear_handoff("pi-a")
        self.assertIsNone(reloaded.handoff("pi-a"))

    def test_holders_are_ordered_by_attachment(self):
        first, _ = reserve(self.store, "pi-a")
        second, _ = reserve(self.store, "pi-b")
        self.store.announce("pi-a", "/conv.jsonl")
        self.store.announce("pi-b", "/conv.jsonl")
        self.store.set_clients("pi-b", 2)
        self.assertEqual([name for name, _ in self.store.holders("/conv.jsonl")],
                         ["pi-b", "pi-a"])
        self.assertEqual(self.store.holders("/other.jsonl"), [])
        del first, second


class ViewerRelay:
    """A relay stub that counts viewers per session id and records transfers."""

    def __init__(self, viewers=None):
        self.viewers = dict(viewers or {})
        self.dropped = []
        self.calls = []

    def viewer_count(self, key):
        return self.viewers.get(key, 0)

    def drop_viewers(self, key):
        self.dropped.append(key)
        self.viewers[key] = 0

    def carry_viewers(self, *arguments):
        self.calls.append(arguments)
        return {"moved": 1}


class MaintenanceTests(unittest.TestCase):
    """The periodic pass owns the cadence; the store owns the mutation."""

    def setUp(self):
        self.base = roots()

    def test_a_pass_expires_a_record_past_the_window(self):
        store, config = store_for(self.base)
        old = 1_000_000.0
        record, _ = reserve(store)
        store.finish(record.id, "exit", 0, now=old)
        maintenance = SessionMaintenance(store, config)
        later = old + (config.gc_idle_hours + 1) * 3600
        self.assertEqual(maintenance.sweep(now=later), 1)
        self.assertIsNone(store.get("pi-a"))

    def test_a_zero_cadence_starts_no_worker(self):
        store, _config = store_for(self.base)
        config = ServiceConfig(session_maintenance_interval=0.0)
        maintenance = SessionMaintenance(store, config)
        maintenance.start()
        try:
            self.assertIsNone(maintenance._thread)
        finally:
            maintenance.stop()

    def test_the_worker_stops_within_its_bound(self):
        store, _config = store_for(self.base)
        config = ServiceConfig(session_maintenance_interval=0.02)
        maintenance = SessionMaintenance(store, config)
        maintenance.start()
        self.assertIsNotNone(maintenance._thread)
        maintenance.stop()
        self.assertIsNone(maintenance._thread)

    def test_a_failed_pass_is_reported_and_the_next_one_still_runs(self):
        store, _config = store_for(self.base)
        config = ServiceConfig(session_maintenance_interval=0.01)
        passes = []

        class FailingReaper:
            def sweep(self, now=None):
                passes.append(now)
                if len(passes) == 1:
                    raise RuntimeError("pass failed")

        output = io.StringIO()
        maintenance = SessionMaintenance(store, config, FailingReaper())
        with mock.patch("sys.stderr", output):
            maintenance.start()
            try:
                deadline = time.monotonic() + 5.0
                while len(passes) < 2 and time.monotonic() < deadline:
                    time.sleep(0.01)
            finally:
                maintenance.stop()
        self.assertGreaterEqual(len(passes), 2)
        self.assertIn("RuntimeError", output.getvalue())


class ListingTests(unittest.TestCase):
    """The listing a revive is chosen from: what is live, what is left."""

    def setUp(self):
        self.base = roots()
        self.addCleanup(shutil.rmtree, self.base[0], True)
        self.store, self.config = store_for(self.base)
        self.saved = os.path.join(self.base[0], "conv.jsonl")
        open(self.saved, "w").close()

    def service(self):
        return SessionService(self.store, None, ViewerRelay({}), self.config)

    def stop(self, name, file):
        record, _ = reserve(self.store, name, file)
        self.store.finish(record.id, "exit", 0)
        return record

    def test_a_stopped_record_says_whether_it_can_be_resumed(self):
        self.stop("pi-a", self.saved)
        self.stop("pi-b", os.path.join(self.base[0], "gone.jsonl"))
        self.stop("pi-c", None)
        rows = {view["name"]: view
                for view in self.service().sessions(include_stopped=True)}
        self.assertTrue(rows["pi-a"]["fileExists"])
        self.assertFalse(rows["pi-b"]["fileExists"], "the file is gone")
        self.assertFalse(rows["pi-c"]["fileExists"], "nothing was recorded")
        self.assertEqual(rows["pi-a"]["phase"], "exited")
        self.assertEqual(self.service().sessions(), [],
                         "a live-only listing leaves them out")
        self.assertEqual(self.service().stopped_count(), 3)

    def test_a_sealed_run_without_its_file_is_absent(self):
        gone = os.path.join(self.base[0], "gone.jsonl")
        self.stop("pi-a", gone)
        self.assertEqual(self.service().inspect("a"),
                         {"name": "pi-a", "run": "inactive",
                          "conversation": "absent"})

    def test_a_live_holder_of_the_path_is_no_absence(self):
        shared = os.path.join(self.base[0], "held.jsonl")
        self.stop("pi-a", shared)
        reserve(self.store, "pi-host", shared)
        self.assertFalse(os.path.exists(shared), "the holder has not written it")
        answer = self.service().inspect("pi-a")
        self.assertEqual(answer["run"], "inactive")
        self.assertEqual(answer["conversation"], "present",
                         "another run holds the path")

    def started(self, name):
        record, _ = reserve(self.store, name, self.saved)
        self.store.mark_started(record.id, os.getpid(),
                                ProcessIdentity.current(os.getpid()))
        # The first model turn of the run: an offer raised while idle binds
        # to the turn that starts after it.
        self.store.publish(name, "busy", seq=1, turn=1)
        return record

    def test_a_consented_reap_is_listed_as_finished(self):
        record = self.started("pi-a")
        self.assertTrue(self.store.mark_reap(record.id, record.generation, 0))
        self.store.finish(record.id, "reap", 0)
        [row] = self.service().sessions(include_stopped=True)
        self.assertEqual(row["desired"], "running",
                         "the lifecycle intent is preserved")
        self.assertEqual(row["ended"]["verdict"], "settled")
        self.assertEqual(row["ended"]["cause"], "reap")

    def test_a_reap_that_crashed_is_listed_as_unfinished(self):
        record = self.started("pi-b")
        self.assertTrue(self.store.mark_reap(record.id, record.generation, 0))
        self.store.finish(record.id, "reap", -9)
        [row] = self.service().sessions(include_stopped=True)
        self.assertNotEqual(row["ended"]["verdict"], "settled",
                            "consent is not an ending that crashed")

    def test_a_run_that_ended_without_a_seal_is_unknown(self):
        record, _ = reserve(self.store, "pi-a", self.saved)
        record.phase = "exited"
        answer = self.service().inspect("pi-a")
        self.assertEqual(answer["run"], "unknown",
                         "recovery may leave a process behind")
        self.assertEqual(answer["conversation"], "unknown")

    def test_an_unreadable_path_is_unknown(self):
        hidden = os.path.join(self.base[0], "conv.jsonl")
        open(hidden, "w").close()
        self.stop("pi-a", hidden)
        denied = PermissionError(13, "Permission denied")
        with mock.patch("os.stat", side_effect=denied):
            answer = self.service().inspect("pi-a")
        self.assertEqual(answer["conversation"], "unknown",
                         "an unreadable path proves nothing")

    def test_a_run_replaced_while_classifying_is_unknown(self):
        old = os.path.join(self.base[0], "old.jsonl")
        open(old, "w").close()
        self.stop("pi-a", old)
        store, base = self.store, self.base

        def raced(path, holders):
            fresh = os.path.join(base[0], "new.jsonl")
            open(fresh, "w").close()
            reserve(store, "pi-a", fresh)
            os.remove(old)
            return "missing"

        with mock.patch.object(SessionService, "_path_state",
                               staticmethod(raced)):
            answer = self.service().inspect("pi-a")
        self.assertEqual(answer["run"], "unknown",
                         "the run changed while its path was classified")
        self.assertEqual(answer["conversation"], "unknown")

    def test_a_reused_name_that_resumes_is_still_choosing(self):
        conv = os.path.join(self.base[0], "conv.jsonl")
        open(conv, "w").close()
        self.stop("pi-a", conv)
        self.store.reserve("pi-a", "/tmp", ["pi", "--resume"],
                           80, 24, None, None, ["pi"], owner())
        first = self.store.inspect_snapshot("pi-a")
        self.assertTrue(first["pendingSelection"],
                        "the inherited file is not this run's choice")
        removed = []
        self.store.collect_unheld([conv], removed.append)
        self.assertEqual(removed, [], "a choosing launch keeps every file")
        self.store.announce("pi-a", "/tmp/other.jsonl")
        self.assertFalse(self.store.inspect_snapshot("pi-a")
                         ["pendingSelection"])

    def test_both_short_selector_forms_keep_a_generation_choosing(self):
        from pi_platform import ProcessControl
        launcher = ProcessControl()
        for flag in ("-r", "-c"):
            name = "pi-" + flag[1]
            record, _ = self.store.reserve(
                name, "/tmp", launcher.pi_argv([flag]), 80, 24, None, None,
                launcher.pi_argv([flag]), owner())
            self.assertTrue(record.selection_pending,
                            "%s selects a conversation" % flag)
            self.assertTrue(self.store.inspect_snapshot(name)
                            ["pendingSelection"],
                            "%s is read past the launcher's shell seam" % flag)
        negatives = (
            (launcher.pi_argv([]), "no arguments selects nothing"),
            (launcher.pi_argv(["--", "-r"]),
             "an argument after the separator is Pi's own"),
            (["sh", "-c", "true"], "a shell's -c is not a resume"),
            (["sh", "-c", "true", "-r"], "nor a trailing -r"))
        for index, (arguments, why) in enumerate(negatives):
            record, created = self.store.reserve(
                "pi-neg-%d" % index, "/tmp", arguments, 80, 24, None, None,
                arguments, owner())
            self.assertTrue(created, why)
            self.assertFalse(record.selection_pending, why)

    def test_a_launch_that_has_not_named_its_conversation_is_no_absence(self):
        gone = os.path.join(self.base[0], "gone.jsonl")
        self.stop("pi-a", gone)
        self.store.reserve("pi-host", "/tmp", ["pi", "--resume"],
                           80, 24, None, None, ["pi"], owner())
        answer = self.service().inspect("pi-a")
        self.assertEqual(answer["conversation"], "unknown",
                         "the resume may select the conversation inspected")

    def test_a_holder_reached_by_another_spelling_is_no_absence(self):
        conv = os.path.join(self.base[0], "conv-hold.jsonl")
        self.stop("pi-a", conv)
        reserve(self.store, "pi-host", os.path.join(self.base[0], ".",
                                                    "conv-hold.jsonl"))
        answer = self.service().inspect("pi-a")
        self.assertEqual(answer["conversation"], "present",
                         "the same path, spelled differently, is held")

    def test_a_recorded_name_answers_its_stored_spelling_and_directory(self):
        self.stop("pi-a", self.saved)
        self.assertEqual(self.service().recorded("a"),
                         {"name": "pi-a", "dir": "/tmp",
                          "file": self.saved})
        self.assertIsNone(self.service().recorded("nobody"),
                          "a name with no record promises nothing")


class AttachRelay(ViewerRelay):
    """A relay that records the attach and the resize an attach may skip."""

    def __init__(self, accepted="viewer"):
        ViewerRelay.__init__(self)
        self.accepted = accepted
        self.attached = []
        self.resized = []

    def attach(self, key, generation, connection, initial=b"", size=None,
               repaint=False, viewer_id=None):
        self.attached.append((key, generation, initial, size, repaint,
                              viewer_id))
        return self.accepted

    def resize(self, key, cols, rows, viewer_id=None):
        self.resized.append((key, cols, rows, viewer_id))


class AttachTests(unittest.TestCase):
    """An attach takes the size its plan hands over, and nothing else."""

    def setUp(self):
        self.base = roots()
        self.addCleanup(shutil.rmtree, self.base[0], True)
        self.store, self.config = store_for(self.base)
        self.saved = os.path.join(self.base[0], "conv.jsonl")
        open(self.saved, "w", encoding="utf-8").close()

    def attach(self, relay, file=None, cols=80, rows=24):
        record, _ = reserve(self.store, "pi-a", file)
        self.store.mark_started(record.id, os.getpid(),
                                ProcessIdentity.current(os.getpid()))
        service = SessionService(self.store, None, relay, self.config)
        plan = service.attach_plan("pi-a", cols, rows)
        return record, service, plan

    def test_an_interactive_attach_hands_the_repaint_its_size(self):
        relay = AttachRelay()
        record, service, plan = self.attach(relay, self.saved)
        self.assertTrue(plan["repaint"])
        self.assertTrue(service.attach_now(plan, object()))
        self.assertEqual(
            relay.attached,
            [(record.id, record.generation, b"", (80, 24), True,
              plan["viewer"])])
        self.assertEqual(relay.resized, [],
                         "the nudge owns the size it steps away from")

    def test_an_attach_with_nothing_to_repaint_takes_its_size_in_one_step(self):
        relay = AttachRelay()
        record, service, plan = self.attach(relay)
        self.assertFalse(plan["repaint"])
        self.assertTrue(service.attach_now(plan, object()))
        self.assertEqual(
            relay.attached,
            [(record.id, record.generation, b"", (80, 24), False,
              plan["viewer"])])
        self.assertEqual(relay.resized, [])

    def test_a_refused_attach_counts_no_client(self):
        relay = AttachRelay(accepted=None)
        record, service, plan = self.attach(relay)
        self.store.set_clients("pi-a", 3)
        attached = service.attach_now(plan, object())
        self.assertEqual(self.store.get("pi-a").child["clients"], 3,
                         "a refused attach leaves the count it found")
        self.assertEqual(relay.resized, [],
                         "nor sizes a run it never joined")
        self.assertFalse(attached)


class AnnounceTests(unittest.TestCase):
    """A takeover gives the conversation to whichever holder is busiest."""

    def setUp(self):
        self.base = roots()
        self.addCleanup(shutil.rmtree, self.base[0], True)
        self.store, self.config = store_for(self.base)
        self.first, _ = reserve(self.store, "pi-a", "/conv.jsonl")
        self.second, _ = reserve(self.store, "pi-b", "/conv.jsonl")

    def service(self, viewers):
        self.relay = ViewerRelay(viewers)
        return SessionService(self.store, None, self.relay, self.config)

    def test_a_takeover_with_more_viewers_keeps_the_conversation(self):
        service = self.service({self.first.id: 2, self.second.id: 1})
        reply = service.announce("pi-a", "/conv.jsonl", takeover=True)
        self.assertIsNone(reply["handoff"], "the busier holder keeps it")
        self.assertEqual(reply["tookOver"], ["pi-b"],
                         "the duplicate holder hands over")
        self.assertEqual(self.store.handoff("pi-b"),
                         {"name": "pi-a", "file": "/conv.jsonl"})
        self.assertEqual(self.relay.dropped, [self.second.id],
                         "the other holder's viewers are dropped")
        self.assertEqual(self.store.get("pi-b").child["clients"], 0)

    def test_a_takeover_with_fewer_viewers_hands_the_conversation_over(self):
        service = self.service({self.first.id: 0, self.second.id: 1})
        reply = service.announce("pi-a", "/conv.jsonl", takeover=True)
        self.assertEqual(reply["handoff"], {"name": "pi-b",
                                            "state": self.second.state()})
        self.assertEqual(reply["tookOver"], [])
        self.assertEqual(self.store.handoff("pi-a"),
                         {"name": "pi-b", "file": "/conv.jsonl"})
        self.assertEqual(self.relay.calls, [(
            self.first.id, self.first.generation, self.second.id,
            self.second.generation, self.first.cols, self.first.rows)],
            "its viewers follow the conversation")
        self.assertEqual(self.store.get("pi-b").child["clients"], 1)
        self.assertEqual(self.store.get("pi-a").child["clients"], 0)

    def test_a_takeover_without_a_duplicate_holder_changes_nothing(self):
        service = self.service({})
        reply = service.announce("pi-a", "/other.jsonl", takeover=True)
        self.assertIsNone(reply["handoff"])
        self.assertEqual(reply["tookOver"], [])
        self.assertIsNone(self.store.handoff("pi-a"))


class HandoffTests(unittest.TestCase):
    """A handoff follows one conversation, never whatever its name holds."""

    def setUp(self):
        self.base = roots()
        self.addCleanup(shutil.rmtree, self.base[0], True)
        self.store, self.config = store_for(self.base)
        self.service = SessionService(self.store, None, ViewerRelay(),
                                      self.config)
        reserve(self.store, "pi-a", "/conv/a.jsonl")
        target, _ = reserve(self.store, "pi-b", "/conv/a.jsonl")
        self.store.mark_started(target.id, os.getpid(),
                                ProcessIdentity.current(os.getpid()))

    def test_a_handoff_to_a_rebound_destination_is_cleared(self):
        self.store.set_handoff("pi-a", "pi-b", "/conv/a.jsonl")
        self.store.announce("pi-b", "/conv/b.jsonl")
        self.assertIsNone(self.service.handoff_target("pi-a"),
                          "pi-b holds another conversation by then")
        self.assertIsNone(self.store.handoff("pi-a"),
                          "an entry that cannot be followed is not kept")

    def test_a_legacy_handoff_without_a_file_is_cleared(self):
        # Entries written before a handoff stored its file cannot be checked
        # at all, so they are refused rather than followed blindly.
        self.store._handoffs["pi-a"] = {"name": "pi-b"}
        self.assertIsNone(self.service.handoff_target("pi-a"))
        self.assertIsNone(self.store.handoff("pi-a"))

    def test_a_refused_handoff_does_not_stand_in_for_the_record(self):
        self.store.set_handoff("pi-a", "pi-b", "/conv/a.jsonl")
        self.store.announce("pi-b", "/conv/b.jsonl")
        with self.assertRaises(SessionError) as caught:
            self.service.attach_plan("pi-a", 80, 24)
        self.assertEqual(caught.exception.code, "no-session",
                         "the reservation has no child to attach to")
        self.assertIsNone(self.store.handoff("pi-a"))


class SpawnGateBackend:
    """A backend whose spawn blocks, so a stop can land mid-reservation."""

    def __init__(self):
        self.entered = threading.Event()
        self.opened = threading.Event()

    def spawn(self, argv, cwd, env, cols, rows):
        self.entered.set()
        self.opened.wait(5)
        self.child = GatedChild()
        return self.child


class GatedChild:
    """It is the daemon's own pid, so identity is provable without a process."""

    def __init__(self):
        self.pid = os.getpid()
        self.identity = None
        self.terminated = False
        self.closed = False

    def release(self):
        return None

    def terminate(self, grace=None):
        self.terminated = True

    def poll(self):
        return None

    def wait(self, timeout=None):
        return 0

    def close(self):
        self.closed = True


class StubRelay:
    def __init__(self):
        self.closed = []

    def register(self, key, generation, child):
        return True

    def close(self, key):
        self.closed.append(key)

    def finish(self, key, reason="exit"):
        return None


class RecordingRelay:
    """A relay that records what reached a run's master, or refuses it."""

    def __init__(self, accepting=True):
        self.written = []
        self.accepting = accepting

    def input(self, key, data):
        if not self.accepting:
            return False
        self.written.append((key, data))
        return True


class SendRunTests(unittest.TestCase):
    """The fallback types into the run it selected, never into its heir."""

    def setUp(self):
        self.base = tempfile.mkdtemp(prefix="pi-sendrun-")
        self.addCleanup(shutil.rmtree, self.base, True)
        self.config = ServiceConfig(settle_grace=0.5, cancel_grace=0.2)
        self.store = SessionStore(os.path.join(self.base, "sessions.json"),
                                  os.path.join(self.base, "runs"),
                                  self.config)
        self.relay = RecordingRelay()
        self.runner = SessionRunner(self.store, self.relay, self.config,
                                    SpawnGateBackend(),
                                    {"instance": "i-1"})

    def test_a_child_is_told_which_run_it_is(self):
        record, _created = reserve(self.store)
        environment = self.runner._environment(
            "pi-a", record, {"PI_DAEMON_RUN_ID": "a-caller-remembered"})
        self.assertEqual(environment["PI_DAEMON_RUN_ID"], record.id,
                         "the record's identity wins over the caller's")
        self.assertEqual(environment["PI_DAEMON_RUN_GENERATION"],
                         record.generation)

    def test_a_send_run_reaches_exactly_the_run_it_names(self):
        record, _created = reserve(self.store)
        sent = self.runner.send_run(record.id, record.generation,
                                    b"/reload\r")
        self.assertEqual(sent, len(b"/reload\r"))
        self.assertEqual(self.relay.written, [(record.id, b"/reload\r")])

    def test_a_successor_that_took_the_name_is_never_written(self):
        old, _created = reserve(self.store)
        self.store.finish(old.id, "stop", 0)
        heir, _created = reserve(self.store)
        self.assertNotEqual(heir.id, old.id)
        with self.assertRaises(SessionError):
            self.runner.send_run(old.id, old.generation, b"/reload\r")
        self.assertEqual(self.relay.written, [],
                         "the successor received nothing")

    def test_a_stale_generation_of_the_same_run_is_refused(self):
        record, _created = reserve(self.store)
        with self.assertRaises(SessionError):
            self.runner.send_run(record.id, "an-earlier-round",
                                 b"/reload\r")
        self.assertEqual(self.relay.written, [])

    def test_an_unknown_run_is_refused(self):
        with self.assertRaises(SessionError):
            self.runner.send_run("no-such-run", "no-such-round",
                                 b"/reload\r")
        self.assertEqual(self.relay.written, [])

    def test_a_relay_that_dropped_the_run_is_reported(self):
        record, _created = reserve(self.store)
        self.relay.accepting = False
        with self.assertRaises(SessionError):
            self.runner.send_run(record.id, record.generation,
                                 b"/reload\r")

    def test_input_from_a_stale_snapshot_never_reaches_the_heir(self):
        old, _created = reserve(self.store)
        snapshot = self.store.wait_snapshot("pi-a")
        self.store.finish(old.id, "stop", 0)
        reserve(self.store)
        with self.assertRaises(SessionError):
            self.runner.send_run(snapshot["key"], snapshot["generation"],
                                 b"go\r")
        self.assertEqual(self.relay.written, [],
                         "the replacement received nothing")


class RunnerTests(unittest.TestCase):
    def setUp(self):
        self.base = tempfile.mkdtemp(prefix="pi-runner-")
        self.addCleanup(shutil.rmtree, self.base, True)
        self.config = ServiceConfig(settle_grace=0.5, cancel_grace=0.2)
        self.store = SessionStore(os.path.join(self.base, "sessions.json"),
                                  os.path.join(self.base, "runs"), self.config)
        self.backend = SpawnGateBackend()
        self.relay = StubRelay()
        self.runner = SessionRunner(self.store, self.relay, self.config,
                                    self.backend, {"instance": "i-1"})

    def start_in_background(self):
        errors = []

        def start():
            try:
                self.runner.start("pi-a", self.base, ["sh"], 80, 24)
            except Exception as exc:
                errors.append(exc)

        thread = threading.Thread(target=start)
        thread.start()
        self.assertTrue(self.backend.entered.wait(5))
        return thread, errors

    def test_a_stop_during_a_spawn_still_ends_the_child(self):
        thread, errors = self.start_in_background()
        reply = self.runner.stop("pi-a")
        self.assertTrue(reply["queued"], reply)
        self.backend.opened.set()
        thread.join(5)
        self.assertEqual(errors, [])
        self.assertTrue(self.backend.child.terminated)
        record = self.store.get("pi-a")
        self.assertEqual(self.store.stop_reason(record.id), "stop")

    def test_a_shutdown_during_a_spawn_names_the_run(self):
        thread, errors = self.start_in_background()
        self.runner.begin_shutdown("shutdown")
        self.backend.opened.set()
        thread.join(5)
        self.assertEqual(errors, [])
        self.assertTrue(self.backend.child.terminated)
        record = self.store.get("pi-a")
        self.assertEqual(self.store.stop_reason(record.id), "shutdown")

    def test_a_caller_environment_cannot_rename_the_hosted_session(self):
        # The tools refuse a stop that would end the caller by comparing
        # this name, so neither durable nor one-shot environment may set it.
        record = SessionRecord(id="s-1", generation="g-1", name="pi-a",
                              dir=self.base,
                              env={"PI_HOSTED_SESSION": "pi-b",
                                   "PI_HOSTED": "0"})
        environment = self.runner._environment(
            "pi-a", record, {"PI_HOSTED_SESSION": "pi-c"})
        self.assertEqual(environment["PI_HOSTED_SESSION"], "pi-a")
        self.assertEqual(environment["PI_HOSTED"], "1")

    def test_a_hosted_session_is_named_for_comms(self):
        # The comms tools and the operator CLI read this identity, so a
        # session that cannot name itself can neither send nor read mail.
        record = SessionRecord(id="s-1", generation="g-1", name="pi-a",
                              dir=self.base,
                              env={"PI_COMMS_AGENT_ID": "pi-durable"})
        bound = self.runner._environment(
            "pi-a", record, {"PI_COMMS_AGENT_ID": "pi-bound"})
        self.assertEqual(bound["PI_COMMS_AGENT_ID"], "pi-bound")
        self.assertEqual(
            self.runner._environment("pi-a", record, None)["PI_COMMS_AGENT_ID"],
            "pi-a")


class StubService:
    def __init__(self, failure=None):
        self.calls = []
        self.failure = failure

    def __getattr__(self, name):
        def call(*arguments):
            self.calls.append((name, arguments))
            if self.failure is not None:
                raise self.failure
            return {"name": arguments[0] if arguments else None}
        return call

    def recorded_file(self, name):
        return "/conv.jsonl"

    def recorded(self, name):
        return {"name": name, "dir": "/s", "file": "/conv.jsonl"}


class OperationsTests(unittest.TestCase):
    def operations(self, service=None):
        self.service = service or StubService()
        self.stopped = []
        return SessionOperations(
            self.service,
            lambda *mode: self.stopped.append(mode),
            ServiceConfig())

    def test_a_start_needs_an_existing_directory(self):
        reply = self.operations().start(
            {"cmd": "start", "name": "pi-a", "dir": "/does/not/exist",
             "argv": ["sh"]})
        self.assertEqual(reply["error"], "no-dir")

    def test_an_attach_takes_the_connection_only_after_the_reply(self):
        service = StubService()
        service.attach_plan = lambda name, cols, rows: {
            "name": name, "key": "k", "generation": "g", "file": None,
            "state": "idle", "clients": 1, "cols": cols, "rows": rows,
            "repaint": True, "viewer": "v1", "handoff": None}
        operations = self.operations(service)
        action = operations.attach({"cmd": "attach", "name": "pi-a"}, None)
        self.assertIsInstance(action, ControlAction)
        self.assertEqual(action.reply["clients"], 1)
        self.assertEqual(action.reply["viewer"], "v1")
        action.upgrade(socket.socketpair()[0], b"")
        self.assertEqual(service.calls[-1][0], "attach_now")

    def test_a_resize_passes_the_naming_terminal_through(self):
        operations = self.operations()
        operations.resize({"cmd": "resize", "name": "pi-a", "cols": 100,
                           "rows": 40, "viewer": "v1"})
        self.assertEqual(self.service.calls[-1],
                         ("resize", ("pi-a", 100, 40, "v1")))
        operations.resize({"cmd": "resize", "name": "pi-a", "cols": 100,
                           "rows": 40})
        self.assertEqual(self.service.calls[-1],
                         ("resize", ("pi-a", 100, 40, None)))

    def test_a_resize_viewer_must_be_a_viewer_id(self):
        with self.assertRaises(ValueError):
            self.operations().resize({"cmd": "resize", "name": "pi-a",
                                      "cols": 100, "rows": 40,
                                      "viewer": 7})

    def test_gc_reap_ack_rejects_a_non_boolean_empty(self):
        with self.assertRaises(ValueError):
            self.operations().gc_reap_ack({
                "cmd": "gc-reap-ack", "name": "pi-a", "requestId": "req-1",
                "run": "run-1", "generation": "gen-1", "empty": "yes"})

    def test_gc_reap_ack_passes_the_empty_answer_through(self):
        reply = self.operations().gc_reap_ack({
            "cmd": "gc-reap-ack", "name": "pi-a", "requestId": "req-1",
            "run": "run-1", "generation": "gen-1", "empty": True})
        self.assertTrue(reply["ok"])
        self.assertEqual(self.service.calls[-1],
                         ("acknowledge_reap",
                          ("pi-a", "req-1", "run-1", "gen-1", False, True)))

    def test_an_attach_failure_hands_back_the_recorded_file(self):
        reply = self.operations(StubService(SessionError("no-session"))) \
            .attach({"cmd": "attach", "name": "pi-a"}, None)
        self.assertEqual(reply["error"], "no-session")
        self.assertEqual(reply["file"], "/conv.jsonl")
        self.assertEqual(reply["recorded"], "pi-a")
        self.assertEqual(reply["dir"], "/s")

    def test_an_attach_failure_with_a_recorded_name_answers_no_file(self):
        service = StubService(SessionError("no-session"))
        service.recorded = lambda name: {"name": "pi-a", "dir": "/s",
                                         "file": None}
        reply = self.operations(service).attach(
            {"cmd": "attach", "name": "pi-a"}, None)
        self.assertEqual(reply["error"], "no-session")
        self.assertEqual(reply["recorded"], "pi-a")
        self.assertNotIn("file", reply,
                         "a record with no conversation promises none")

    def test_an_attach_failure_without_a_record_answers_no_record(self):
        service = StubService(SessionError("no-session"))
        service.recorded = lambda name: None
        reply = self.operations(service).attach(
            {"cmd": "attach", "name": "pi-a"}, None)
        self.assertEqual(reply, {"ok": False, "error": "no-session"})

    def test_a_listing_counts_the_stopped_records_it_leaves_out(self):
        service = StubService()
        service.sessions = lambda include_stopped=False: [
            {"name": "pi-a", "phase": "running"}]
        service.stopped_count = lambda: 3
        reply = self.operations(service).list({"cmd": "list"})
        self.assertEqual(reply["stopped"], 3)
        self.assertEqual(len(reply["sessions"]), 1)

    def test_an_all_listing_carries_no_stopped_count(self):
        service = StubService()
        service.sessions = lambda include_stopped=False: [
            {"name": "pi-a", "phase": "running"},
            {"name": "pi-b", "phase": "exited"}]
        service.stopped_count = lambda: 1
        reply = self.operations(service).list({"cmd": "list", "all": True})
        self.assertNotIn("stopped", reply)
        self.assertEqual(len(reply["sessions"]), 2)

    def test_an_all_listing_needs_a_boolean(self):
        with self.assertRaises(ValueError):
            self.operations().list({"cmd": "list", "all": "yes"})

    def test_an_attach_with_a_handoff_never_upgrades(self):
        service = StubService()
        service.attach_plan = lambda name, cols, rows: {
            "name": name, "state": "busy", "file": None,
            "handoff": {"name": "pi-b", "state": "busy"}}
        reply = self.operations(service).attach(
            {"cmd": "attach", "name": "pi-a"}, None)
        self.assertEqual(reply["handoff"]["name"], "pi-b")
        self.assertNotIsInstance(reply, ControlAction)

    def test_an_attach_answers_a_real_handoff_plan(self):
        base = roots()
        self.addCleanup(shutil.rmtree, base[0], True)
        store, config = store_for(base)
        source, _ = reserve(store, "pi-a", "/conv.jsonl")
        target, _ = reserve(store, "pi-b", "/conv.jsonl")
        store.mark_started(target.id, os.getpid(),
                           ProcessIdentity.current(os.getpid()))
        store.set_handoff("pi-a", "pi-b", "/conv.jsonl")
        reply = self.operations(
            SessionService(store, None, ViewerRelay(), config)).attach(
                {"cmd": "attach", "name": "pi-a"}, None)
        self.assertNotIsInstance(reply, ControlAction,
                                 "a handoff is answered, not taken")
        self.assertEqual(reply["name"], "pi-a")
        self.assertEqual(reply["state"], source.state())
        self.assertEqual(reply["handoff"],
                         {"name": "pi-b",
                          "state": store.get("pi-b").state()})
        self.assertEqual(reply["clients"], 0)

    def test_an_announce_passes_takeover_through(self):
        operations = self.operations()
        operations.announce({"cmd": "announce", "name": "pi-a",
                             "file": "/conv/a.jsonl", "takeover": True})
        self.assertEqual(self.service.calls[-1],
                         ("announce", ("pi-a", "/conv/a.jsonl", True)))

    def test_a_non_boolean_takeover_is_refused(self):
        with self.assertRaises(ValueError):
            self.operations().announce(
                {"cmd": "announce", "name": "pi-a", "file": "/conv/a.jsonl",
                 "takeover": "yes"})

    def test_a_carry_is_projected_and_named(self):
        reply = self.operations().carry(
            {"cmd": "carry", "name": "pi-a", "to": "pi-b"})
        self.assertEqual(reply["name"], "pi-a")
        self.assertTrue(reply["ok"])
        self.assertEqual(self.service.calls,
                         [("carry", ("pi-a", "pi-b", None))])

    def test_a_carry_to_a_non_name_is_refused(self):
        with self.assertRaises(ValueError):
            self.operations().carry(
                {"cmd": "carry", "name": "pi-a", "to": 7})

    def test_a_held_handover_hosts_only_after_the_client_leaves(self):
        service = StubService()
        hosted = []
        service.handover = lambda dir_, file: {"verdict": "target:pi-x",
                                               "hosted": False,
                                               "target": "pi-x"}
        service.host_handover = lambda *arguments: hosted.append(arguments)
        operations = self.operations(service)
        client, server = socket.socketpair()
        directory = tempfile.mkdtemp(prefix="handover-")
        self.addCleanup(shutil.rmtree, directory, True)
        action = operations.handover(
            {"cmd": "handover", "dir": directory, "file": "/conv.jsonl",
             "hold": True}, server)
        self.assertIsInstance(action, ControlAction)
        self.assertEqual(action.reply, {"ok": True, "verdict": "target:pi-x"})
        self.assertEqual(hosted, [])
        self.assertIsNone(action.after_send)
        client.close()
        action.on_close()
        deadline = time.monotonic() + 5
        while not hosted and time.monotonic() < deadline:
            threading.Event().wait(0.01)
        self.assertEqual(hosted, [("pi-x", directory, "/conv.jsonl", None)])
        server.close()

    def test_a_hosted_conversation_is_not_hosted_again(self):
        service = StubService()
        hosted = []
        service.handover = lambda dir_, file: {"verdict": "hosted:pi-x",
                                               "hosted": True,
                                               "target": "pi-x"}
        service.host_handover = lambda *arguments: hosted.append(arguments)
        directory = tempfile.mkdtemp(prefix="handover-")
        self.addCleanup(shutil.rmtree, directory, True)
        reply = self.operations(service).handover(
            {"cmd": "handover", "dir": directory, "file": "/conv.jsonl",
             "hold": True}, None)
        self.assertEqual(reply, {"ok": True, "verdict": "hosted:pi-x"})
        self.assertEqual(hosted, [])

    def test_a_handover_outside_a_directory_is_no_dir(self):
        reply = self.operations().handover(
            {"cmd": "handover", "dir": "/does/not/exist",
             "file": "/conv.jsonl"}, None)
        self.assertEqual(reply["error"], "no-dir")

    def test_an_unknown_run_state_is_refused(self):
        with self.assertRaises(ValueError):
            self.operations().state({"cmd": "state", "name": "pi-a",
                                     "state": "sleeping"})

    def test_a_shutdown_answers_before_it_stops(self):
        action = self.operations().shutdown({"cmd": "shutdown"})
        self.assertFalse(self.stopped)
        action.after_send()
        self.assertEqual(self.stopped, [("shutdown", "control shutdown")])

    def test_input_is_projected_with_its_byte_count(self):
        service = StubService()
        service.input = lambda name, text: {"name": name, "bytes": len(text)}
        reply = self.operations(service).input(
            {"cmd": "input", "name": "pi-a", "text": "hi"})
        self.assertEqual(reply["bytes"], 2)


class SharedSizeTests(unittest.TestCase):
    """The shared size each policy derives from the tracked terminals."""

    def test_smallest_is_the_componentwise_minimum(self):
        size = SharedSize("smallest")
        size.admit("a", 80, 40)
        size.admit("b", 120, 24)
        self.assertEqual(size.shared(), (80, 24))

    def test_latest_follows_the_newest_report(self):
        size = SharedSize("latest")
        size.admit("a", 80, 40)
        size.admit("b", 120, 24)
        self.assertEqual(size.shared(), (120, 24))
        size.admit("a", 90, 30)
        self.assertEqual(size.shared(), (90, 30))

    def test_assume_leaves_named_terminals_alone(self):
        size = SharedSize("smallest")
        size.admit("a", 80, 40)
        size.admit("b", 120, 24, named=True)
        size.assume(60, 20)
        self.assertEqual(size.shared(), (60, 20))
        self.assertEqual(size.forget("b"), (120, 24, True))
        self.assertEqual(size.forget("missing"), None)

    def test_forget_grows_the_shared_size(self):
        size = SharedSize("smallest")
        size.admit("a", 80, 40)
        size.admit("b", 120, 24)
        self.assertEqual(size.forget("a"), (80, 40, False))
        self.assertEqual(size.shared(), (120, 24))

    def test_due_is_only_an_ungiven_size_and_empty_answers_none(self):
        size = SharedSize("smallest")
        self.assertIsNone(size.shared())
        self.assertIsNone(size.due())
        size.admit("a", 80, 24)
        self.assertEqual(size.due(), (80, 24))
        size.given((80, 24))
        self.assertIsNone(size.due())


@unittest.skipUnless(os.name == "posix", "POSIX PTY backend coverage")
class RelayTests(unittest.TestCase):
    def setUp(self):
        self.child = None
        self.relay = None
        self.config = ServiceConfig(settle_grace=1.0)
        self.backend = PosixPtyBackend(self.config)

    def tearDown(self):
        if self.relay is not None:
            self.relay.stop()
        if self.child is not None:
            self.child.terminate(grace=0.2)
            self.child.close()

    def spawn(self, script):
        self.child = self.backend.spawn(["sh", "-c", script], REPO,
                                        dict(os.environ), 80, 24)
        self.child.release()
        self.relay = SessionRelay(self.config)
        self.relay.start()
        self.relay.register("k", "g", self.child)

    def attach(self):
        viewer, peer = socket.socketpair()
        self.relay.attach("k", "g", viewer)
        return peer

    def attach_sized(self, size, repaint=False, viewer_id=None):
        viewer, peer = socket.socketpair()
        assigned = self.relay.attach("k", "g", viewer, size=size,
                                     repaint=repaint, viewer_id=viewer_id)
        return peer, assigned

    def size_of(self, key="k"):
        import fcntl
        import struct
        import termios

        master = self.relay._sessions[key].child.master
        packed = fcntl.ioctl(master, termios.TIOCGWINSZ, b"\0" * 8)
        rows, cols = struct.unpack("HH", packed[:4])
        return cols, rows

    def wait_size(self, key, expected, timeout=2.0):
        deadline = time.monotonic() + timeout
        while self.size_of(key) != expected and time.monotonic() < deadline:
            time.sleep(0.01)
        return self.size_of(key)

    def read_until(self, connection, marker, timeout=5.0):
        buffer = b""
        deadline = time.monotonic() + timeout
        connection.settimeout(0.5)
        while marker not in buffer and time.monotonic() < deadline:
            try:
                chunk = connection.recv(65536)
            except socket.timeout:
                continue
            if not chunk:
                break
            buffer += chunk
        return buffer

    def test_a_refused_attach_yields_no_viewer_id(self):
        self.spawn("printf 'READY\\n'; read line")
        viewer, peer = socket.socketpair()
        self.addCleanup(viewer.close)
        self.addCleanup(peer.close)
        self.assertIsNone(self.relay.attach("k", "stale", viewer))
        self.assertEqual(self.relay.viewer_count("k"), 0)

    def test_output_reaches_a_viewer_and_input_reaches_the_child(self):
        self.spawn("printf 'READY\\n'; read line; printf 'GOT:%s\\n' \"$line\"")
        viewer = self.attach()
        self.assertIn(b"READY", self.read_until(viewer, b"READY"))
        self.relay.input("k", b"hello\n")
        self.assertIn(b"GOT:hello", self.read_until(viewer, b"GOT:hello"))
        viewer.close()

    def test_a_finished_session_releases_its_viewers(self):
        self.spawn("read line; printf 'BYE\\n'")
        viewer = self.attach()
        self.relay.input("k", b"go\n")
        self.assertIn(b"BYE", self.read_until(viewer, b"BYE"))
        self.child.wait(5)
        self.relay.finish("k")
        viewer.settimeout(5)
        self.assertEqual(viewer.recv(65536), b"")

    def test_final_output_reaches_a_viewer_before_release(self):
        self.spawn("read line; printf 'LAST\\n'; exit 3")
        viewer = self.attach()
        self.relay.input("k", b"go\n")
        self.child.wait(5)
        self.relay.finish("k")
        self.assertIn(b"LAST", self.read_until(viewer, b"LAST"))
        viewer.settimeout(5)
        self.assertEqual(viewer.recv(65536), b"")
        viewer.close()

    def test_an_attached_viewer_repaints_a_cleared_screen(self):
        # The child answers the nudge: a WINCH it reports proves the step,
        # which an unchanged size would never raise.
        self.spawn("trap 'printf W' WINCH; printf 'X\\n'; "
                   "while :; do sleep 0.05; done")
        time.sleep(0.3)
        viewer, peer = socket.socketpair()
        self.addCleanup(peer.close)
        self.relay.attach("k", "g", viewer, size=(80, 24), repaint=True)
        seen = self.read_until(peer, b"W")
        self.assertIn(b"\x1b[2J", seen)
        self.assertLess(seen.index(b"\x1b[2J"), seen.index(b"W"),
                        "the clear leads the repaint the nudge asks for")
        self.assertNotIn(b"X", seen, "a stale frame is never replayed")
        # The nudge is restored by the loop, not by a sleeping caller.
        deadline = time.monotonic() + 5
        while self.relay._repaints and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertEqual(self.relay._repaints, {})
        self.assertEqual(self.size_of(), (80, 24))
        viewer.close()

    def test_an_attach_without_a_repaint_replays_the_backlog(self):
        self.spawn("printf 'X\\n'; read line")
        time.sleep(0.3)
        viewer = self.attach()
        self.assertIn(b"X", self.read_until(viewer, b"X"))
        viewer.close()

    def test_a_second_viewer_shares_the_stream(self):
        self.spawn("read line; printf 'SHARED\\n'")
        first, second = self.attach(), self.attach()
        self.relay.input("k", b"go\n")
        self.assertIn(b"SHARED", self.read_until(first, b"SHARED"))
        self.assertIn(b"SHARED", self.read_until(second, b"SHARED"))
        first.close()
        second.close()

    def test_a_carried_viewer_repaints_a_cleared_screen(self):
        self.spawn("printf 'X\\n'; sleep 5")
        other = self.spawn_second("printf 'T\\n'; sleep 5")
        time.sleep(0.3)
        viewer = self.attach()
        self.assertIn(b"X", self.read_until(viewer, b"X"))
        moved = self.relay.carry_viewers("k", "g", other, "g2", 100, 40)
        self.assertEqual(moved, {"moved": 1})
        seen = self.read_until(viewer, b"T")
        self.assertIn(b"\x1b[2J", seen)
        self.assertEqual(self.relay.viewer_count("k"), 0)
        # The nudge is restored by the loop, not by a sleeping caller.
        deadline = time.monotonic() + 5
        while self.relay._repaints and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertEqual(self.relay._repaints, {})
        viewer.close()

    def test_a_resize_retargets_a_pending_repaint_restore(self):
        self.spawn("printf 'X\\n'; read line")
        other = self.spawn_second()
        time.sleep(0.3)
        viewer = self.attach()
        self.assertIn(b"X", self.read_until(viewer, b"X"))
        self.relay.carry_viewers("k", "g", other, "g2", 100, 40)
        self.relay.resize(other, 120, 50)
        # The restore the carry still owed must not undo the new size.
        time.sleep(self.config.repaint_tick * 4)
        self.assertEqual(self.size_of(other), (120, 50))
        self.assertEqual(self.relay._repaints, {})
        viewer.close()

    def test_a_larger_terminal_leaves_a_shared_child_alone(self):
        self.spawn("printf 'X\\n'; read line")
        first, _ = self.attach_sized((80, 24), viewer_id="v1")
        second, _ = self.attach_sized((120, 40), viewer_id="v2")
        self.assertEqual(self.size_of(), (80, 24))
        held = self.relay.resize("k", 150, 50, "v2")
        self.assertEqual(held, ("k", (80, 24)))
        self.assertEqual(self.size_of(), (80, 24))
        first.close()
        second.close()

    def test_a_detach_hands_the_child_the_next_smallest_size(self):
        self.spawn("printf 'X\\n'; read line")
        first, first_id = self.attach_sized((80, 24), viewer_id="v1")
        second, _ = self.attach_sized((120, 40), viewer_id="v2")
        self.assertEqual(self.size_of(), (80, 24))
        self.relay.detach("k", first_id)
        self.assertEqual(self.wait_size("k", (120, 40)), (120, 40))
        first.close()
        second.close()

    def test_a_resize_during_a_nudge_keeps_the_step(self):
        self.config = ServiceConfig(settle_grace=1.0, repaint_tick=0.5)
        self.spawn("printf 'X\\n'; read line")
        peer, viewer_id = self.attach_sized((80, 24), repaint=True,
                                            viewer_id="v1")
        self.assertEqual(self.size_of(), (79, 24))
        self.relay.resize("k", 80, 24, viewer_id)
        self.assertEqual(self.size_of(), (79, 24),
                         "the step is still owed before the restore")
        self.assertEqual(self.relay._repaints["k"][1:3], (80, 24))
        self.assertEqual(self.wait_size("k", (80, 24)), (80, 24))
        self.assertEqual(self.relay._repaints, {})
        peer.close()

    def test_a_carried_terminal_is_resized_by_its_own_id(self):
        self.spawn("printf 'X\\n'; read line")
        other = self.spawn_second("printf 'T\\n'; read line")
        peer, viewer_id = self.attach_sized((80, 24), viewer_id="v1")
        self.relay.carry_viewers("k", "g", other, "g2", 100, 40)
        held = self.relay.resize("k", 100, 30, viewer_id)
        self.assertEqual(held, (other, (100, 30)))
        self.assertEqual(self.wait_size(other, (100, 30)), (100, 30))
        self.assertEqual(self.size_of("k"), (80, 24))
        peer.close()

    def test_the_latest_policy_follows_the_last_terminal(self):
        self.config = ServiceConfig(settle_grace=1.0,
                                    relay_size_policy="latest")
        self.spawn("printf 'X\\n'; read line")
        first, _ = self.attach_sized((80, 24), viewer_id="v1")
        self.assertEqual(self.size_of(), (80, 24))
        second, _ = self.attach_sized((120, 40), viewer_id="v2")
        self.assertEqual(self.size_of(), (120, 40))
        self.relay.resize("k", 150, 50, "v1")
        self.assertEqual(self.size_of(), (150, 50))
        first.close()
        second.close()

    def test_a_carry_across_a_replaced_generation_is_refused(self):
        self.spawn("printf 'X\\n'; sleep 5")
        other = self.spawn_second()
        time.sleep(0.3)
        viewer = self.attach()
        self.assertIn(b"X", self.read_until(viewer, b"X"))
        self.assertIsNone(
            self.relay.carry_viewers("k", "g-stale", other, "g2", 80, 24))
        self.assertEqual(self.relay.viewer_count("k"), 1)
        viewer.close()

    def spawn_second(self, script="sleep 5"):
        second = self.backend.spawn(["sh", "-c", script], REPO,
                                    dict(os.environ), 80, 24)
        second.release()
        self.addCleanup(lambda: (second.terminate(grace=0.2), second.close()))
        self.relay.register("k2", "g2", second)
        return "k2"


@unittest.skipUnless(os.name == "posix", "POSIX PTY winsize coverage")
class NudgeTests(unittest.TestCase):
    """A repaint nudge always steps to a size the child has never had."""

    def setUp(self):
        self.master, self.slave = os.openpty()
        self.addCleanup(os.close, self.master)
        self.addCleanup(os.close, self.slave)

    def size(self):
        import fcntl
        import struct
        import termios

        packed = fcntl.ioctl(self.master, termios.TIOCGWINSZ, b"\0" * 8)
        rows, cols = struct.unpack("HH", packed[:4])
        return cols, rows

    def test_every_terminal_steps_away_and_returns(self):
        for cols, rows in ((80, 24), (80, 1), (1, 1)):
            set_winsize(self.master, cols, rows)
            temporary = stepped_size(cols, rows)
            self.assertNotEqual(temporary, (cols, rows))
            set_winsize(self.master, *temporary)
            self.assertEqual(self.size(), temporary)
            set_winsize(self.master, cols, rows)
            self.assertEqual(self.size(), (cols, rows))


@unittest.skipUnless(sys.platform == "win32", "Windows ConPTY hosting")
class WindowsSessionTests(unittest.TestCase):
    """A hosted session on this host's real PTY backend.

    The backend is the one Application composes, so this is the Windows
    equivalent of the POSIX relay coverage above: a real pseudoconsole, a
    recorded child, the relay's own read loop and a viewer that receives
    what the child printed.
    """

    def setUp(self):
        self.base = tempfile.mkdtemp(prefix="pi-win-session-")
        self.addCleanup(shutil.rmtree, self.base, True)
        self.app = DaemonApplication.from_environment({
            "PI_DAEMON_STATE_DIR": os.path.join(self.base, "state"),
            "PI_DAEMON_RUNTIME_DIR": os.path.join(self.base, "runtime"),
            "PI_CODING_AGENT_DIR": os.path.join(self.base, "agent"),
        })
        self.app.start()
        self.addCleanup(self.app.stop)

    def read_until(self, connection, marker, timeout=20.0):
        buffer = b""
        deadline = time.monotonic() + timeout
        connection.settimeout(0.5)
        while marker not in buffer and time.monotonic() < deadline:
            try:
                chunk = connection.recv(65536)
            except socket.timeout:
                continue
            if not chunk:
                break
            buffer += chunk
        return buffer

    def test_a_hosted_session_prints_and_ends(self):
        sessions = self.app._sessions
        sessions.start("pi-a", self.base, ["cmd.exe", "/c", "echo HOSTED"],
                       80, 24)
        plan = sessions.attach_plan("pi-a", 80, 24)
        viewer, peer = socket.socketpair()
        self.addCleanup(viewer.close)
        self.addCleanup(peer.close)
        self.assertTrue(sessions.attach_now(plan, viewer))
        self.assertIn(b"HOSTED", self.read_until(peer, b"HOSTED"))
        sessions.stop("pi-a")
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            if not any(view["name"] == "pi-a"
                       for view in sessions.sessions()):
                break
            time.sleep(0.05)
        self.assertEqual([view["name"] for view in sessions.sessions()], [])


class CarryRelay:
    """A relay that records the transfer instead of moving sockets."""

    def __init__(self, result=None):
        self.result = {"moved": 1} if result is None else result
        self.calls = []

    def carry_viewers(self, *arguments):
        self.calls.append(arguments)
        return self.result


class CarryRunner:
    """A runner that reserves the target instead of spawning a process."""

    def __init__(self, store, created=True, failure=None):
        self.store = store
        self.created = created
        self.failure = failure
        self.started = []
        self.stopped = []

    def start(self, name, dir_, argv, cols, rows, env=None, env_once=None,
              file=None, durable_argv=None):
        if self.failure:
            raise SessionError(self.failure)
        self.started.append((name, dir_, argv, cols, rows, file))
        if not self.created:
            record, _ = self.store.reserve(name, dir_, argv, cols, rows, None,
                                           None, argv, owner())
            self.store.finish(record.id, "done", None)
            return self.store.get(name), False
        durable = durable_argv or argv
        record, _ = self.store.reserve(name, dir_, durable, cols, rows, None,
                                       file, durable, owner())
        return record, True

    def stop_run(self, key, generation, reason="stop"):
        self.stopped.append((key, generation))
        return True


class CarryTests(unittest.TestCase):
    def setUp(self):
        self.base = tempfile.mkdtemp(prefix="pi-carry-")
        self.addCleanup(shutil.rmtree, self.base, True)
        self.store, self.config = store_for(roots())
        self.source, _ = reserve(self.store, "pi-a")
        self.relay = CarryRelay()
        self.runner = CarryRunner(self.store)
        self.carry = SessionCarry(self.store, self.runner, self.relay,
                                  PiCommand({}))

    def test_carry_to_an_existing_session_moves_the_viewers(self):
        target, _ = reserve(self.store, "pi-b")
        reply = self.carry.carry("pi-a", to="pi-b")
        self.assertEqual(reply, {"name": "pi-b"})
        self.assertEqual(self.runner.started, [])
        self.assertEqual(self.relay.calls, [(
            self.source.id, self.source.generation, target.id,
            target.generation, self.source.cols, self.source.rows)])
        self.assertTrue(self.store.get("pi-a").live())

    def test_a_fresh_target_is_spawned_beside_the_source(self):
        reply = self.carry.carry("pi-a", argv=["pi", "--continue"])
        name = reply["name"]
        self.assertTrue(name.startswith("pi-"), name)
        self.assertNotEqual(name, "pi-a")
        spawned = self.runner.started[0]
        self.assertEqual(spawned[0], name)
        self.assertEqual(spawned[1], self.source.dir)
        self.assertEqual((spawned[3], spawned[4]),
                         (self.source.cols, self.source.rows))
        self.assertEqual(spawned[2][-1], "--continue")
        self.assertIn("pi", spawned[2])
        self.assertTrue(self.store.get("pi-a").live())

    def test_a_rejected_transfer_drops_only_the_target_it_created(self):
        self.relay.result = None
        with self.assertRaises(SessionError) as caught:
            self.carry.carry("pi-a")
        self.assertEqual(caught.exception.code, "no-session")
        self.assertEqual(len(self.runner.stopped), 1)
        self.assertFalse(self.store.get("pi-a").generation ==
                         self.runner.stopped[0][1])

    def test_a_rejected_transfer_never_stops_an_existing_target(self):
        reserve(self.store, "pi-b")
        self.relay.result = None
        with self.assertRaises(SessionError):
            self.carry.carry("pi-a", to="pi-b")
        self.assertEqual(self.runner.stopped, [])
        self.assertTrue(self.store.get("pi-b").live())

    def test_a_lost_name_race_is_name_taken(self):
        self.runner.created = False
        with self.assertRaises(SessionError) as caught:
            self.carry.carry("pi-a")
        self.assertEqual(caught.exception.code, "name-taken")

    def test_a_name_cannot_carry_into_itself(self):
        with self.assertRaises(SessionError) as caught:
            self.carry.carry("pi-a", to="pi-a")
        self.assertEqual(caught.exception.code, "no-session")

    def test_an_unknown_source_is_no_session(self):
        with self.assertRaises(SessionError) as caught:
            self.carry.carry("pi-absent")
        self.assertEqual(caught.exception.code, "no-session")

    def test_a_stopped_name_is_never_reused_for_a_fresh_target(self):
        base = os.path.basename(self.source.dir).replace(":", "_")
        if base.startswith("="):
            base = base[1:]
        with mock.patch("pi_daemon.sessions.carry.time.time_ns",
                        return_value=7):
            digest = hashlib.sha256(
                ("%d-%d-%d" % (7, os.getpid(), 0)).encode()).hexdigest()[:4]
            stopped = "pi-%s-%s" % (base, digest)
        record, _ = reserve(self.store, stopped)
        self.store.finish(record.id, "done", None)
        reply = self.carry.carry("pi-a")
        self.assertNotEqual(reply["name"], stopped)
        self.assertEqual(self.store.get(stopped).generation, record.generation)
        self.assertFalse(self.store.get(stopped).live())

    def test_the_pi_seam_keeps_an_explicit_argv_and_shims_a_bare_pi(self):
        command = PiCommand({})
        self.assertEqual(command.fresh(["sh", "-c", "true"]),
                         ["sh", "-c", "true"])
        self.assertEqual(command.fresh([])[-1], "pi")
        self.assertEqual(command.fresh(["pi", "--x"])[-1], "--x")
        self.assertIn("pi", command.fresh(["pi", "--x"]))
        self.assertEqual(command.task("x")[-3:], ["pi", "--", "x"])
        self.assertNotIn("--name", command.task("x"))
        self.assertEqual(command.fresh(["/bin/true"]), ["/bin/true"])
        self.assertEqual(command.fresh(None), command.fresh([]))
        self.assertNotIn("--name", command.fresh(["pi", "-c"]))
        hosted, durable = command.resume("/conv.jsonl", message="carry on")
        self.assertIn("/conv.jsonl", hosted)
        self.assertIn("carry on", hosted)
        self.assertNotIn("carry on", durable)


class FailingBackend:
    """A backend whose spawn fails, so a revive never reaches a child."""

    def spawn(self, argv, cwd, env, cols, rows):
        raise OSError("no terminal to spawn")


class ReapTests(unittest.TestCase):
    """The offer is due once, and only the run it names may accept it."""

    WINDOW = 1.0

    class Child:
        """A relayed child whose PTY is not this test's subject."""

        def output_handle(self):
            return -1

        def read_output(self, limit):
            return b""

        def write_input(self, data):
            return len(data)

        def set_winsize(self, cols, rows):
            pass

        def close(self):
            pass

    def setUp(self):
        self.base = roots()
        self.now = 1_000_000.0
        self.turn = 0
        self.stamp = 0
        self.store, _config = store_for(self.base)
        self.config = ServiceConfig(session_reap_idle_hours=self.WINDOW)
        self.relay = SessionRelay(ServiceConfig(relay_tick=0.01))
        self.relay.start()
        self.reaper = GcReaper(self.base[0], self.store, self.relay,
                               self.config, clock=lambda: self.now)

    def tearDown(self):
        self.relay.stop()

    def running(self, name="pi-a"):
        record, _created = reserve(self.store, name=name)
        self.store.mark_started(record.id, os.getpid(),
                                ProcessIdentity.current(os.getpid()))
        self.relay.register(record.id, record.generation, ReapTests.Child())
        self.settle(record, "idle")
        return record

    def settle(self, record, state):
        # The extension numbers every model turn it begins, and an offer
        # binds to that number: a busy publish starts the next turn.
        if state == "busy":
            self.turn += 1
        # The extension numbers every state it publishes, so one stamp
        # never names two states.
        self.stamp += 1
        self.store.publish(record.name, state, seq=self.stamp, turn=self.turn,
                           now=self.now)
        self.relay._sessions[record.id].activity_at = self.now

    def advance(self, hours):
        self.now += hours * 3600

    def test_a_detached_idle_run_past_the_window_is_offered_once(self):
        record = self.running()
        self.advance(self.WINDOW + 0.1)
        self.assertEqual(self.reaper.sweep(), [record.name])
        request = load_request(self.reaper.request_path(record.name))
        self.assertEqual(request["run"], record.id)
        self.assertEqual(request["generation"], record.generation)
        self.assertTrue(request["requestId"])
        self.assertEqual(request["answers"], ["turn", "empty"])
        self.assertEqual(self.reaper.sweep(), [],
                         "one offer per idle episode")

    def test_an_empty_answer_at_the_offered_idle_turn_is_accepted(self):
        record = self.running()
        self.advance(self.WINDOW + 0.1)
        [name] = self.reaper.sweep()
        request = load_request(self.reaper.request_path(name))
        answer = self.reaper.acknowledge(name, request["requestId"],
                                         record.id, record.generation,
                                         empty=True)
        self.assertEqual(answer, {"acknowledged": True,
                                  "requestId": request["requestId"]})
        self.assertEqual(self.store.stop_reason(record.id), "reap")
        self.assertTrue(self.relay.input(record.id, b"x") is False,
                        "a claimed run takes no input")
        self.assertFalse(os.path.exists(self.reaper.request_path(name)))

    def test_an_empty_answer_after_a_model_turn_is_refused(self):
        record = self.running()
        self.advance(self.WINDOW + 0.1)
        [name] = self.reaper.sweep()
        request = load_request(self.reaper.request_path(name))
        self.settle(record, "busy")
        answer = self.reaper.acknowledge(name, request["requestId"],
                                         record.id, record.generation,
                                         empty=True)
        self.assertFalse(answer["acknowledged"])
        self.assertIsNone(self.store.stop_reason(record.id))

    def test_a_turn_answer_while_idle_is_still_refused(self):
        record = self.running()
        self.advance(self.WINDOW + 0.1)
        [name] = self.reaper.sweep()
        request = load_request(self.reaper.request_path(name))
        answer = self.reaper.acknowledge(name, request["requestId"],
                                         record.id, record.generation)
        self.assertFalse(answer["acknowledged"],
                         "the turn path still requires its own model turn")
        self.assertIsNone(self.store.stop_reason(record.id))

    def test_an_empty_answer_after_input_is_refused(self):
        record = self.running()
        self.advance(self.WINDOW + 0.1)
        [name] = self.reaper.sweep()
        request = load_request(self.reaper.request_path(name))
        self.assertTrue(self.relay.input(record.id, b"x"))
        answer = self.reaper.acknowledge(name, request["requestId"],
                                         record.id, record.generation,
                                         empty=True)
        self.assertFalse(answer["acknowledged"])
        self.assertIsNone(self.store.stop_reason(record.id))

    def test_an_empty_claim_is_not_abandoned_within_grace(self):
        record = self.running()
        self.advance(self.WINDOW + 0.1)
        [name] = self.reaper.sweep()
        request = load_request(self.reaper.request_path(name))
        self.assertTrue(self.reaper.acknowledge(
            name, request["requestId"], record.id,
            record.generation, empty=True)["acknowledged"])
        grace = self.config.reap_claim_grace
        self.advance(grace / 7200.0)
        self.assertEqual(self.reaper.sweep(), [])
        self.assertEqual(self.store.stop_reason(record.id), "reap")
        self.assertTrue(self.relay.input(record.id, b"x") is False,
                        "a claim inside its grace still fences the run")
        self.advance(grace / 3600.0)
        self.assertEqual(self.reaper.sweep(), [])
        self.assertIsNone(self.store.stop_reason(record.id))
        self.assertTrue(self.relay.input(record.id, b"x"))

    def test_mark_reap_empty_requires_the_offered_idle_turn(self):
        record = self.running()
        self.assertTrue(self.store.reap_idle(record.id, record.generation, 0))
        self.assertFalse(self.store.reap_idle(record.id, record.generation, 1))
        self.settle(record, "busy")
        self.assertFalse(self.store.mark_reap(
            record.id, record.generation, 0, empty=True))
        self.assertIsNone(self.store.stop_reason(record.id))

    def test_an_attached_run_is_never_offered(self):
        record = self.running()
        viewer, peer = socket.socketpair()
        self.addCleanup(peer.close)
        self.addCleanup(viewer.close)
        self.relay._sessions[record.id].viewers["v"] = viewer
        self.advance(self.WINDOW + 0.1)
        self.assertEqual(self.reaper.sweep(), [])

    def test_a_later_model_turn_cannot_answer_the_offer(self):
        record = self.running()
        self.advance(self.WINDOW + 0.1)
        [name] = self.reaper.sweep()
        request = load_request(self.reaper.request_path(name))
        self.settle(record, "busy")
        # The agent run is unchanged, so this is the second model turn of the
        # same one: the offer was raised for the first, which no longer binds.
        first = self.store.run_state(record.name)
        self.settle(record, "busy")
        second = self.store.run_state(record.name)
        self.assertEqual(second["run"], first["run"],
                         "the agent run itself never changed")
        self.assertEqual(second["turn"], first["turn"] + 1,
                         "only the model turn advanced")
        self.assertEqual(
            self.reaper.acknowledge(name, request["requestId"], record.id,
                                    record.generation),
            {"acknowledged": False},
            "a later model turn does not answer an earlier one's offer")

    def test_a_busy_run_is_never_offered(self):
        record = self.running()
        self.settle(record, "busy")
        self.advance(self.WINDOW + 0.1)
        self.assertEqual(self.reaper.sweep(), [])

    def test_a_freshly_detached_run_is_not_offered(self):
        self.running()
        self.advance(self.WINDOW / 2)
        self.assertEqual(self.reaper.sweep(), [])

    def test_a_zero_window_offers_nothing(self):
        self.running()
        self.reaper._config = ServiceConfig(session_reap_idle_hours=0.0)
        self.advance(100)
        self.assertEqual(self.reaper.sweep(), [])

    def test_accepting_the_offer_claims_the_run_and_names_the_ending(self):
        record = self.running()
        self.advance(self.WINDOW + 0.1)
        [name] = self.reaper.sweep()
        request = load_request(self.reaper.request_path(name))
        # The offer stands for the model turn it raised: the run is inside
        # that turn when it answers.
        self.settle(record, "busy")
        answer = self.reaper.acknowledge(name, request["requestId"],
                                         record.id, record.generation)
        self.assertEqual(answer, {"acknowledged": True,
                                  "requestId": request["requestId"]})
        self.assertEqual(self.store.stop_reason(record.id), "reap")
        self.assertTrue(self.relay.input(record.id, b"x") is False,
                        "a claimed run takes no input")
        self.assertFalse(os.path.exists(self.reaper.request_path(name)))
        again = self.reaper.acknowledge(name, request["requestId"],
                                        record.id, record.generation)
        self.assertTrue(again["acknowledged"], "the answer is idempotent")

    def test_an_attached_run_refuses_the_offer(self):
        record = self.running()
        self.advance(self.WINDOW + 0.1)
        [name] = self.reaper.sweep()
        request = load_request(self.reaper.request_path(name))
        # The turn answered the offer: only the viewer can refuse it now.
        self.settle(record, "busy")
        viewer, peer = socket.socketpair()
        self.addCleanup(peer.close)
        self.addCleanup(viewer.close)
        self.relay._sessions[record.id].viewers["v"] = viewer
        answer = self.reaper.acknowledge(name, request["requestId"],
                                         record.id, record.generation)
        self.assertFalse(answer["acknowledged"])
        self.assertIsNone(self.store.stop_reason(record.id))

    def test_a_stop_that_landed_first_keeps_its_reason(self):
        record = self.running()
        self.advance(self.WINDOW + 0.1)
        [name] = self.reaper.sweep()
        request = load_request(self.reaper.request_path(name))
        # The stop lands between the offer and its answer: the answer may
        # not overwrite an ending that is already decided.
        self.store.stop_run(record.id, record.generation, reason="stop")
        self.settle(record, "busy")
        answer = self.reaper.acknowledge(name, request["requestId"],
                                         record.id, record.generation)
        self.assertFalse(answer["acknowledged"])
        self.assertEqual(self.store.stop_reason(record.id), "stop")
        self.assertTrue(os.path.exists(self.reaper.request_path(name)),
                        "a refused answer leaves the offer unspent")

    def test_a_stale_request_id_is_refused(self):
        record = self.running()
        self.advance(self.WINDOW + 0.1)
        self.reaper.sweep()
        answer = self.reaper.acknowledge(record.name, "stale",
                                         record.id, record.generation)
        self.assertFalse(answer["acknowledged"])

    def test_a_later_turn_cannot_spend_the_offer(self):
        record = self.running()
        self.advance(self.WINDOW + 0.1)
        [name] = self.reaper.sweep()
        request = load_request(self.reaper.request_path(name))
        # The turn after the offer's own: work this episode never raised.
        self.settle(record, "busy")
        self.settle(record, "idle")
        self.settle(record, "busy")
        answer = self.reaper.acknowledge(name, request["requestId"],
                                         record.id, record.generation)
        self.assertFalse(answer["acknowledged"], "a stale turn is refused")
        self.assertIsNone(self.store.stop_reason(record.id))
        self.assertTrue(self.relay.input(record.id, b"x"),
                        "a refused offer claims nothing")

    def test_the_next_episode_offer_is_accepted_in_its_own_turn(self):
        record = self.running()
        self.advance(self.WINDOW + 0.1)
        [name] = self.reaper.sweep()
        stale = load_request(self.reaper.request_path(name))
        # The offer's own turn passed unanswered; a later answer is refused.
        self.settle(record, "busy")
        self.settle(record, "idle")
        refused = self.reaper.acknowledge(name, stale["requestId"],
                                          record.id, record.generation)
        self.assertFalse(refused["acknowledged"])
        # Real activity renews the episode: the next sweep offers again,
        # with a request id of its own.
        self.assertTrue(self.relay.input(record.id, b"x"))
        self.relay._sessions[record.id].activity_at = self.now
        self.advance(self.WINDOW + 0.1)
        self.reaper.sweep()
        fresh = load_request(self.reaper.request_path(name))
        self.assertIsNotNone(fresh, "a new episode is offered again")
        self.assertNotEqual(fresh["requestId"], stale["requestId"])
        # The fresh offer is answered inside the turn it raised.
        self.settle(record, "busy")
        answer = self.reaper.acknowledge(name, fresh["requestId"],
                                         record.id, record.generation)
        self.assertTrue(answer["acknowledged"])
        self.assertEqual(self.store.stop_reason(record.id), "reap")

    def test_an_ended_turn_cannot_spend_the_offer(self):
        record = self.running()
        self.advance(self.WINDOW + 0.1)
        [name] = self.reaper.sweep()
        request = load_request(self.reaper.request_path(name))
        # The turn the offer raised took its answer: the run is idle again.
        self.settle(record, "busy")
        self.settle(record, "idle")
        answer = self.reaper.acknowledge(name, request["requestId"],
                                         record.id, record.generation)
        self.assertFalse(answer["acknowledged"])
        self.assertIsNone(self.store.stop_reason(record.id))

    def test_a_failed_mark_gives_the_claim_back(self):
        record = self.running()
        self.advance(self.WINDOW + 0.1)
        [name] = self.reaper.sweep()
        request = load_request(self.reaper.request_path(name))
        self.settle(record, "busy")
        errors = io.StringIO()
        with mock.patch.object(sys, "stderr", errors), \
                mock.patch.object(self.store, "_write_run_state",
                                  side_effect=OSError("disk full")):
            answer = self.reaper.acknowledge(name, request["requestId"],
                                             record.id, record.generation)
        self.assertFalse(answer["acknowledged"])
        self.assertIsNone(self.store.stop_reason(record.id),
                          "an unrecorded ending names no reason")
        self.assertTrue(self.relay.input(record.id, b"x"),
                        "a claim that never landed admits input")
        self.assertIn("disk full", errors.getvalue(),
                      "the failed write is named")
        self.assertTrue(os.path.exists(self.reaper.request_path(name)),
                        "the offer is still the run's to accept")

    def test_a_claim_its_run_outlived_idle_is_handed_back(self):
        record = self.running()
        self.advance(self.WINDOW + 0.1)
        [name] = self.reaper.sweep()
        request = load_request(self.reaper.request_path(name))
        self.settle(record, "busy")
        self.assertTrue(self.reaper.acknowledge(
            name, request["requestId"], record.id,
            record.generation)["acknowledged"])
        self.settle(record, "idle")
        grace = self.config.reap_claim_grace
        # Inside the grace the claim stands: the shutdown it named may be
        # under way.
        self.advance(grace / 7200.0)
        self.assertEqual(self.reaper.sweep(), [])
        self.assertFalse(self.relay.input(record.id, b"x"),
                         "a claim inside its grace still fences the run")
        # Past it the ending never came, and the run takes input again.
        self.advance(grace / 3600.0)
        self.assertEqual(self.reaper.sweep(), [])
        self.assertIsNone(self.store.stop_reason(record.id))
        self.assertTrue(self.relay.input(record.id, b"x"))

    def test_a_claim_the_run_outlived_is_handed_back(self):
        record = self.running()
        self.advance(self.WINDOW + 0.1)
        [name] = self.reaper.sweep()
        request = load_request(self.reaper.request_path(name))
        self.settle(record, "busy")
        self.assertTrue(self.reaper.acknowledge(
            name, request["requestId"], record.id,
            record.generation)["acknowledged"])
        self.assertFalse(self.relay.input(record.id, b"x"),
                         "the claim fences the run while it stands")
        # The run went on working: the ending the claim named never came.
        self.settle(record, "idle")
        self.settle(record, "busy")
        self.assertEqual(self.reaper.sweep(), [])
        self.assertIsNone(self.store.stop_reason(record.id))
        self.assertTrue(self.relay.input(record.id, b"x"),
                        "an abandoned claim is given back")

    def test_the_claim_can_be_handed_back(self):
        record = self.running()
        self.advance(self.WINDOW + 0.1)
        [name] = self.reaper.sweep()
        request = load_request(self.reaper.request_path(name))
        self.settle(record, "busy")
        self.reaper.acknowledge(name, request["requestId"],
                                record.id, record.generation)
        self.assertTrue(self.reaper.release(name, request["requestId"]))
        self.assertTrue(self.relay.input(record.id, b"x"))

    def test_the_request_lives_under_the_daemons_own_state_root(self):
        self.running()
        self.advance(self.WINDOW + 0.1)
        self.reaper.sweep()
        self.assertEqual(os.path.dirname(self.reaper.request_path("pi-a")),
                         os.path.join(self.base[0], "reap-offers"))

    def test_an_attach_after_the_claim_is_refused(self):
        record = self.running()
        self.advance(self.WINDOW + 0.1)
        [name] = self.reaper.sweep()
        request = load_request(self.reaper.request_path(name))
        self.settle(record, "busy")
        self.reaper.acknowledge(name, request["requestId"],
                                record.id, record.generation)
        viewer, peer = socket.socketpair()
        try:
            accepted = self.relay.attach(record.id, record.generation, viewer)
            self.assertFalse(accepted, "a claimed run admits no viewer")
        finally:
            peer.close()

    def test_an_ignored_offer_survives_the_turn_that_answered_it(self):
        record = self.running()
        self.advance(self.WINDOW + 0.1)
        self.assertEqual(self.reaper.sweep(), ["pi-a"])
        first = load_request(self.reaper.request_path("pi-a"))
        # The offer starts one turn. It ends idle again with no input and no
        # attach, so the offer is spent rather than repeated.
        self.settle(record, "busy")
        self.settle(record, "idle")
        self.advance(1)
        self.assertEqual(self.reaper.sweep(), [])
        self.assertIsNone(load_request(self.reaper.request_path("pi-a")))
        # A second turn is work the episode did not account for: the run
        # earned a fresh offer.
        self.settle(record, "busy")
        self.settle(record, "idle")
        self.advance(1)
        self.assertEqual(self.reaper.sweep(), ["pi-a"])
        self.assertNotEqual(
            load_request(self.reaper.request_path("pi-a"))["requestId"],
            first["requestId"])

    def test_a_multi_turn_answer_spends_the_episode(self):
        record = self.running()
        self.advance(self.WINDOW + 0.1)
        self.assertEqual(self.reaper.sweep(), ["pi-a"])
        # The offer's run is refused by a prerequisite, then explains itself:
        # three model turns, and it settles without answering.
        for _ in range(3):
            self.settle(record, "busy")
        self.settle(record, "idle")
        for _ in range(3):
            self.advance(self.WINDOW + 0.1)
            self.assertEqual(self.reaper.sweep(), [],
                             "the answering run renews no episode")
        self.assertIsNone(load_request(self.reaper.request_path("pi-a")))
        # A later run is work the episode did not account for.
        self.settle(record, "busy")
        self.settle(record, "idle")
        self.advance(self.WINDOW + 0.1)
        self.assertEqual(self.reaper.sweep(), ["pi-a"])

    def test_a_new_episode_earns_a_new_offer(self):
        record = self.running()
        self.advance(self.WINDOW + 0.1)
        self.assertEqual(self.reaper.sweep(), ["pi-a"])
        first = load_request(self.reaper.request_path("pi-a"))
        session = self.relay._sessions[record.id]
        viewer, peer = socket.socketpair()
        self.addCleanup(peer.close)
        self.addCleanup(viewer.close)
        session.viewers["v"] = viewer
        session.touch()
        session.viewers.clear()
        session.touch()
        session.activity_at = self.now
        self.advance(self.WINDOW + 0.1)
        self.assertEqual(self.reaper.sweep(), ["pi-a"])
        self.assertNotEqual(
            load_request(self.reaper.request_path("pi-a"))["requestId"],
            first["requestId"])

    def test_purge_clears_the_retired_offer_directory(self):
        retired = os.path.join(self.base[0], "gc-reap")
        os.makedirs(retired)
        with open(os.path.join(retired, "pi-a.json"), "w",
                  encoding="utf-8") as handle:
            handle.write("{}")
        self.running()
        self.advance(self.WINDOW + 0.1)
        self.reaper.sweep()
        self.reaper.purge()
        self.assertEqual(os.listdir(retired), [],
                         "a predecessor's offer must not survive")
        self.assertFalse(os.path.exists(self.reaper.request_path("pi-a")))

    def test_a_consented_reap_seals_as_settled(self):
        state = {"state": "idle", "seq": 1, "announced": True}
        verdict = RunOutcome.seal({"aborted": False}, "idle", True, "reap",
                                  0, 1_000_000.0)
        self.assertEqual(verdict["verdict"], "settled")
        self.assertEqual(verdict["cause"], "reap")
        self.assertEqual(state["state"], "idle")

    def test_a_revived_name_is_offered_again(self):
        record = self.running()
        self.advance(self.WINDOW + 0.1)
        [name] = self.reaper.sweep()
        request = load_request(self.reaper.request_path(name))
        self.settle(record, "busy")
        self.reaper.acknowledge(name, request["requestId"],
                                record.id, record.generation)
        # The same conversation returns under the same name and a new run
        # before the next sweep: the claim belonged to the run that ended.
        self.store.finish(record.id, "exit", 0)
        revived, _created = reserve(self.store, name="pi-a")
        self.store.mark_started(revived.id, os.getpid(),
                                ProcessIdentity.current(os.getpid()))
        self.relay.register(revived.id, revived.generation, ReapTests.Child())
        self.settle(revived, "idle")
        self.advance(self.WINDOW + 0.1)
        self.assertEqual(self.reaper.sweep(), ["pi-a"],
                         "a successor gets its own offer")
        fresh = load_request(self.reaper.request_path("pi-a"))
        self.assertNotEqual(fresh["requestId"], request["requestId"])
        self.assertEqual(fresh["run"], revived.id)

    def test_releasing_the_claim_forgets_the_reason(self):
        record = self.running()
        self.advance(self.WINDOW + 0.1)
        [name] = self.reaper.sweep()
        request = load_request(self.reaper.request_path(name))
        self.settle(record, "busy")
        self.reaper.acknowledge(name, request["requestId"],
                                record.id, record.generation)
        self.reaper.release(name, request["requestId"])
        self.assertIsNone(self.store.stop_reason(record.id),
                          "an ending that never happened names no reason")
        self.assertEqual(self.reaper.sweep(), [],
                         "the offer is not re-asked in this episode")

    def test_expiry_reads_the_seal_after_a_store_reload(self):
        now = time.time()
        record, _created = self.store.reserve(
            "pi-a", "/tmp", ["sh"], 80, 24, None, None, ["sh"], owner(),
            now=now - 400 * 3600)
        self.store.finish(record.id, "exit", 0, now=now)
        # The run files are the authority: a fresh process starts with no
        # in-memory run states, so a run that started long ago and just
        # ended must not be aged out by its start.
        reopened, _config = store_for(self.base)
        self.assertEqual(reopened.prune_expired(now=now), 0,
                         "a run that just ended is not aged by its start")


class ResumeTests(unittest.TestCase):
    """/resume opens any conversation: its live holder, or one it hosts."""

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="work-", dir=SCRATCH)
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.file = os.path.join(self.dir, "conversation.jsonl")
        with open(self.file, "w", encoding="utf-8") as handle:
            handle.write("{}\n")
        self.store, self.config = store_for(roots())
        self.source, _ = reserve(self.store, "pi-a", "/current.jsonl")
        self.relay = ViewerRelay()
        self.runner = CarryRunner(self.store)
        self.carry = SessionCarry(self.store, self.runner, self.relay,
                                  PiCommand({}))
        self.service = SessionService(self.store, self.runner, self.relay,
                                      self.config, self.carry)

    def test_a_conversation_nobody_holds_is_hosted_and_the_viewers_follow(self):
        reply = self.service.resume("pi-a", self.file)
        name = reply["name"]
        self.assertNotEqual(name, "pi-a")
        spawned = self.runner.started[0]
        self.assertEqual(spawned[0], name)
        self.assertEqual(spawned[1], self.source.dir)
        self.assertIn("--session", spawned[2])
        self.assertIn(self.file, spawned[2])
        self.assertEqual(spawned[5], self.file)
        target = self.store.get(name)
        self.assertEqual(self.relay.calls, [(
            self.source.id, self.source.generation, target.id,
            target.generation, self.source.cols, self.source.rows)])
        self.assertEqual(reply, {"name": name, "state": target.state()})
        self.assertTrue(self.store.get("pi-a").live())
        self.assertIsNone(self.store.handoff("pi-a"))

    def test_a_live_holder_is_joined_and_nothing_is_spawned(self):
        holder, _ = reserve(self.store, "pi-b", self.file)
        reply = self.service.resume("pi-a", self.file)
        self.assertEqual(reply["name"], "pi-b")
        self.assertEqual(self.runner.started, [])
        self.assertEqual(self.relay.calls, [(
            self.source.id, self.source.generation, holder.id,
            holder.generation, self.source.cols, self.source.rows)])

    def test_a_holder_lost_during_the_move_keeps_no_handoff(self):
        holder, _ = reserve(self.store, "pi-b", self.file)
        self.relay.carry_viewers = lambda *arguments: None
        with self.assertRaises(SessionError) as caught:
            self.service.resume("pi-a", self.file)
        self.assertEqual(caught.exception.code, "no-session")
        self.assertIsNone(self.store.handoff("pi-a"),
                          "a handoff nothing followed is not kept")
        del holder

    def test_a_resume_handoff_keeps_the_requested_destination_file(self):
        holder, _ = reserve(self.store, "pi-b", self.file)
        self.store.mark_started(holder.id, os.getpid(),
                                ProcessIdentity.current(os.getpid()))
        reply = self.service.resume("pi-a", self.file)
        self.assertEqual(reply["name"], "pi-b")
        self.assertEqual(self.store.handoff("pi-a"),
                         {"name": "pi-b", "file": self.file})
        self.assertEqual(self.service.handoff_target("pi-a"),
                         {"name": "pi-b",
                          "state": self.store.get("pi-b").state()},
                         "the destination still holds what was asked for")

    def test_a_stopped_name_is_revived_under_its_stored_spelling(self):
        old, _ = self.store.reserve("old", self.dir, ["sh"], 80, 24, None,
                                    self.file, ["sh"], owner())
        self.store.set_handoff("old", "pi-a", self.file)
        self.store.finish(old.id, "done", None)
        reply = self.service.resume("pi-a", self.file)
        self.assertEqual(reply["name"], "old")
        self.assertEqual(self.runner.started[0][1], self.dir)
        self.assertNotEqual(self.store.get("old").generation,
                            old.generation)
        self.assertIsNone(self.store.handoff("old"))
        names = {view["name"] for view in self.store.snapshot(True)}
        self.assertEqual(names, {"pi-a", "old"})

    def test_the_newest_stopped_holder_names_the_conversation(self):
        older, _ = self.store.reserve("pi-older", self.dir, ["sh"], 80, 24,
                                      None, self.file, ["sh"], owner(),
                                      now=1.0)
        newer, _ = self.store.reserve("pi-newer", self.dir, ["sh"], 80, 24,
                                      None, self.file, ["sh"], owner(),
                                      now=2.0)
        self.store.finish(older.id, "done", None)
        self.store.finish(newer.id, "done", None)
        reply = self.service.resume("pi-a", self.file)
        self.assertEqual(reply["name"], "pi-newer")

    def test_a_deleted_recorded_directory_falls_back_to_the_source(self):
        gone = tempfile.mkdtemp(prefix="gone-", dir=SCRATCH)
        old, _ = self.store.reserve("pi-old", gone, ["sh"], 80, 24, None,
                                    self.file, ["sh"], owner())
        self.store.finish(old.id, "done", None)
        shutil.rmtree(gone)
        reply = self.service.resume("pi-a", self.file)
        self.assertEqual(reply["name"], "pi-old")
        self.assertEqual(self.runner.started[0][1], self.source.dir)

    def test_a_source_holding_the_conversation_is_left_alone(self):
        reply = self.service.resume("pi-a", self.source.file)
        self.assertEqual(reply, {"name": "pi-a",
                                 "state": self.store.get("pi-a").state()})
        self.assertEqual(self.runner.started, [])
        self.assertEqual(self.relay.calls, [])

    def test_a_failed_spawn_moves_no_viewer(self):
        self.runner.failure = "spawn-failed"
        with self.assertRaises(SessionError) as caught:
            self.service.resume("pi-a", self.file)
        self.assertEqual(caught.exception.code, "spawn-failed")
        self.assertEqual(self.relay.calls, [])
        self.assertEqual(self.runner.stopped, [])

    def test_a_rejected_transfer_stops_only_the_hosted_run(self):
        self.relay.carry_viewers = lambda *arguments: None
        with self.assertRaises(SessionError) as caught:
            self.service.resume("pi-a", self.file)
        self.assertEqual(caught.exception.code, "no-session")
        target = self.store.get(self.runner.started[0][0])
        self.assertEqual(self.runner.stopped,
                         [(target.id, target.generation)])
        self.assertTrue(self.store.get("pi-a").live())

    def test_a_missing_conversation_is_not_hosted(self):
        os.unlink(self.file)
        with self.assertRaises(SessionError) as caught:
            self.service.resume("pi-a", self.file)
        self.assertEqual(caught.exception.code, "no-file")
        self.assertEqual(self.runner.started, [])
        self.assertEqual(self.relay.calls, [])

    def test_a_stopped_source_is_no_session(self):
        self.store.finish(self.source.id, "done", None)
        with self.assertRaises(SessionError) as caught:
            self.service.resume("pi-a", self.file)
        self.assertEqual(caught.exception.code, "no-session")
        self.assertEqual(self.runner.started, [])

    def test_no_free_name_is_answered_without_spawning(self):
        with mock.patch.object(self.carry, "_free_name", return_value=None):
            with self.assertRaises(SessionError) as caught:
                self.service.resume("pi-a", self.file)
        self.assertEqual(caught.exception.code, "no-free-name")
        self.assertEqual(self.runner.started, [])

    def test_a_failed_start_leaves_a_stopped_name_intact(self):
        store, config = store_for(roots())
        old, _ = store.reserve("pi-old", self.dir, ["sh"], 80, 24, None,
                               self.file, ["sh"], owner())
        store.set_handoff("pi-old", "pi-a", self.file)
        store.finish(old.id, "done", None)
        reserve(store, "pi-a", "/current.jsonl")
        relay = ViewerRelay()
        runner = SessionRunner(store, StubRelay(), config, FailingBackend(),
                               {"instance": "i-1"})
        carry = SessionCarry(store, runner, relay, PiCommand({}))
        service = SessionService(store, runner, relay, config, carry)
        with self.assertRaises(SessionError) as caught:
            service.resume("pi-a", self.file)
        self.assertEqual(caught.exception.code, "spawn-failed")
        kept = store.get("pi-old")
        self.assertEqual(kept.generation, old.generation)
        self.assertFalse(kept.live())
        self.assertEqual(store._run_keys["pi-old"], old.id)
        self.assertEqual(store.handoff("pi-old"),
                         {"name": "pi-a", "file": self.file})
        self.assertEqual({view["name"] for view in store.snapshot(True)},
                         {"pi-a", "pi-old"})

    def test_a_lost_name_race_is_name_taken(self):
        self.runner.created = False
        with self.assertRaises(SessionError) as caught:
            self.service.resume("pi-a", self.file)
        self.assertEqual(caught.exception.code, "name-taken")


class HandoverTests(unittest.TestCase):
    def setUp(self):
        # The target name comes from the directory's own name, and a colon in
        # it is what the sanitiser replaces. A Windows filesystem cannot hold
        # a colon, so the directory is made with a portable prefix there and
        # the sanitiser is covered by the cases that spell the name itself.
        self.dir = tempfile.mkdtemp(prefix="work", dir=SCRATCH)
        named = os.path.join(SCRATCH, "work:" + os.path.basename(self.dir)[4:])
        try:
            os.rename(self.dir, named)
        except OSError:
            pass
        else:
            self.dir = named
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.file = os.path.join(self.dir, "conversation.jsonl")
        with open(self.file, "w", encoding="utf-8") as handle:
            handle.write("{}\n")
        self.store, self.config = store_for(roots())
        self.runner = CarryRunner(self.store)
        self.handover = SessionHandover(self.store, self.runner,
                                       PiCommand({}), self.config,
                                       settle=0)
        self.base = os.path.basename(self.dir).replace(":", "_")

    def test_a_free_directory_names_the_primary_target(self):
        self.assertEqual(self.handover.target(self.dir, self.file),
                         "pi-" + self.base)

    def test_another_directory_holding_the_name_gets_a_digest(self):
        self.store.reserve("pi-" + self.base, "/elsewhere", ["sh"], 80, 24,
                           None, None, ["sh"], owner())
        target = self.handover.target(self.dir, self.file)
        self.assertTrue(target.startswith("pi-%s-" % self.base), target)
        self.assertEqual(len(target.rsplit("-", 1)[1]), 6)
        self.assertTrue(self.handover.taken("pi-" + self.base, self.dir))
        self.assertFalse(self.handover.taken(target, self.dir))

    def test_the_same_directory_keeps_the_primary_target(self):
        self.store.reserve("pi-" + self.base, self.dir, ["sh"], 80, 24,
                           None, self.file, ["sh"], owner())
        self.assertEqual(self.handover.target(self.dir, self.file),
                         "pi-" + self.base)
        self.assertFalse(self.handover.taken("pi-" + self.base, self.dir))

    def test_hosting_resumes_the_file_under_its_promised_target(self):
        name = self.handover.host("pi-" + self.base, self.dir, self.file)
        self.assertEqual(name, "pi-" + self.base)
        spawned = self.runner.started[0]
        self.assertEqual(spawned[0], name)
        self.assertEqual(spawned[1], self.dir)
        self.assertIn("--session", spawned[2])
        self.assertIn(self.file, spawned[2])
        self.assertEqual(spawned[5], self.file)
        self.assertTrue(self.store.get(name).live())

    def test_a_gone_conversation_is_not_hosted(self):
        os.unlink(self.file)
        self.assertIsNone(
            self.handover.host("pi-" + self.base, self.dir, self.file))
        self.assertEqual(self.runner.started, [])

    def test_a_name_hosted_meanwhile_is_not_hosted_twice(self):
        self.store.reserve("pi-" + self.base, self.dir, ["sh"], 80, 24,
                           None, self.file, ["sh"], owner())
        self.assertIsNone(
            self.handover.host("pi-" + self.base, self.dir, self.file))
        self.assertEqual(self.runner.started, [])

    def test_the_promised_name_wins_over_a_newly_busy_primary(self):
        self.store.reserve("pi-" + self.base, "/elsewhere", ["sh"], 80, 24,
                           None, None, ["sh"], owner())
        name = self.handover.host("pi-elsewhere", self.dir, self.file)
        self.assertEqual(name, "pi-elsewhere")

    def test_the_message_is_launched_but_never_remembered(self):
        self.handover.host("pi-" + self.base, self.dir, self.file, "carry on")
        spawned = self.runner.started[0]
        self.assertEqual(spawned[5], self.file)
        record = self.store.get("pi-" + self.base)
        self.assertIn("carry on", spawned[2])
        self.assertNotIn("carry on", record.argv)
        self.assertNotIn("carry on", record.resume_argv)


class StubReload:
    """A round whose grace decides: names in `consumed` ack, the rest wait."""

    def __init__(self, consumed=(), write_failed=(), claimed=False,
                 late_consumed=()):
        self.signals = []
        self.runs = []
        self.claimed = []
        self.entries = 0
        self.inside = 0
        self.overlapped = False
        self.consumed = list(consumed)
        self.late_consumed = list(late_consumed)
        self.write_failed = set(write_failed)
        self.claimable = claimed

    def token(self):
        return "tok"

    def signal(self, name, token, run=None, generation=None):
        if name in self.write_failed:
            return False
        self.signals.append((name, token))
        self.runs.append((name, run, generation))
        return True

    def await_consumed(self, names, tokens=None):
        self.entries += 1
        self.inside += 1
        if self.inside > 1:
            self.overlapped = True
        try:
            return [name for name in names
                    if name in self.consumed]
        finally:
            self.inside -= 1

    def claim(self, name, token):
        self.claimed.append((name, token))
        if name in self.late_consumed:
            return False
        return self.claimable


class StubSender:
    def __init__(self, failing=(), raising=(), store=None):
        self.sent = []
        self.failing = set(failing)
        self.raising = set(raising)
        self.store = store

    def send(self, name, data):
        if name in self.raising:
            raise TimeoutError("the relay did not answer")
        if name in self.failing:
            raise SessionError("write-failed")
        self.sent.append((name, data))
        return len(data)

    def send_run(self, key, generation, data):
        """The identity-scoped delivery: resolve the key for the report."""
        name = self.store.name_of(key) if self.store is not None else None
        if name is None:
            raise SessionError("write-failed")
        return self.send(name, data)


class SignalTests(unittest.TestCase):
    def setUp(self):
        self.state, _runtime = roots()
        self.reload = SessionReload(self.state, grace=0.0, poll=0.0,
                                    sleep=lambda _s: None)

    def test_a_signal_carries_its_round_in_the_filename_and_the_body(self):
        self.assertTrue(self.reload.signal("pi-a", "round-1", "run-1", "gen-1"))
        path = self.reload.path("pi-a", "round-1")
        with open(path, encoding="utf-8") as handle:
            payload = json.load(handle)
        self.assertEqual(payload["token"], "round-1")
        self.assertEqual((payload["run"], payload["generation"]),
                         ("run-1", "gen-1"), "the request names its run")
        self.assertEqual(os.listdir(self.reload.directory("pi-a")),
                         ["round-1.json"])

    def test_each_round_carries_a_fresh_name(self):
        self.assertNotEqual(self.reload.token(), self.reload.token())

    def test_consumption_is_the_deletion_of_that_rounds_file(self):
        self.reload.signal("pi-a", "round-1", "run-1", "gen-1")
        self.assertFalse(self.reload.consumed("pi-a", "round-1"))
        self.assertEqual(
            self.reload.await_consumed(["pi-a"], {"pi-a": "round-1"}), [])
        self.assertTrue(self.reload.claim("pi-a", "round-1"))
        self.assertTrue(self.reload.consumed("pi-a", "round-1"))
        self.assertEqual(
            self.reload.await_consumed(["pi-a"], {"pi-a": "round-1"}),
            ["pi-a"])

    def test_a_claim_never_deletes_another_rounds_request(self):
        self.reload.signal("pi-a", "round-2", "run-1", "gen-1")
        self.assertFalse(self.reload.claim("pi-a", "round-1"))
        self.assertFalse(self.reload.consumed("pi-a", "round-2"))
        self.assertTrue(self.reload.claim("pi-a", "round-2"))

    def test_a_claim_of_an_absent_request_answers_so(self):
        self.assertFalse(self.reload.claim("pi-a", "round-1"))

    def test_an_unreadable_request_is_not_an_acknowledgement(self):
        self.assertTrue(self.reload.signal("pi-a", "round-1", "run-1",
                                           "gen-1"))
        directory = self.reload.directory("pi-a")
        if os.name != "posix" or os.geteuid() == 0:
            self.skipTest("POSIX permissions are not enforced here")
        os.chmod(directory, 0o000)
        try:
            self.assertFalse(self.reload.consumed("pi-a", "round-1"))
        finally:
            os.chmod(directory, 0o700)
        self.assertFalse(self.reload.consumed("pi-a", "round-1"))
        self.assertTrue(self.reload.claim("pi-a", "round-1"))

    def test_a_name_the_directory_cannot_hold_is_refused(self):
        self.assertFalse(self.reload.signal("../pi-a", "round-1", "run-1", "gen-1"))
        self.assertFalse(self.reload.signal("", "round-1", "run-1", "gen-1"))

    def test_a_purge_drops_what_a_previous_run_left(self):
        self.reload.signal("pi-a", "round-1", "run-1", "gen-1")
        self.reload.signal("pi-a", "round-2", "run-1", "gen-1")
        self.reload.signal("pi-b", "round-3", "run-2", "gen-2")
        self.reload.purge()
        self.assertEqual(
            self.reload.await_consumed(["pi-a", "pi-b"],
                                       {"pi-a": "round-1",
                                        "pi-b": "round-3"}),
            ["pi-a", "pi-b"])

    def test_a_purge_drops_a_half_written_request(self):
        directory = self.reload.directory("pi-a")
        os.makedirs(directory, exist_ok=True)
        with open(os.path.join(directory, "round-1.json.tmp"), "w",
                  encoding="utf-8") as handle:
            handle.write("{")
        self.reload.purge()
        self.assertEqual(os.listdir(directory), [])

    def test_a_signal_that_cannot_be_written_leaves_no_temporary(self):
        blocked = os.path.join(self.state, "not-a-directory")
        with open(blocked, "w", encoding="utf-8") as handle:
            handle.write("x")
        reload = SessionReload(os.path.join(blocked, "state"), grace=0.0,
                               poll=0.0)
        self.assertFalse(reload.signal("pi-a", "round-1", "run-1", "gen-1"))

    def test_the_poll_never_overshoots_the_grace(self):
        now = [0.0]
        slept = []

        def sleep(seconds):
            slept.append(seconds)
            now[0] += seconds

        reload = SessionReload(self.state, grace=0.05, poll=60.0,
                               clock=lambda: now[0], sleep=sleep)
        reload.signal("pi-a", "round-1", "run-1", "gen-1")
        reload.await_consumed(["pi-a"], {"pi-a": "round-1"})
        self.assertEqual(slept, [0.05], "one wait, capped at the grace")


class ReloadRoundTests(unittest.TestCase):
    def setUp(self):
        self.base = roots()
        self.store, self.config = store_for(self.base)
        reserve(self.store, "pi-idle", file="/conv/idle.jsonl")
        reserve(self.store, "pi-busy", file="/conv/busy.jsonl")
        busier, _ = reserve(self.store, "pi-waiting", file="/conv/wait.jsonl")
        self.store.mark_started(busier.id, os.getpid(),
                               ProcessIdentity.current(os.getpid()))
        self.store.publish("pi-busy", "busy")
        self.store.publish("pi-waiting", "waiting")
        headless, _ = reserve(self.store, "pi-headless")
        shell, _ = reserve(self.store, "pi-shell")
        self.store.finish(shell.id, "stop", 0)

    def service(self, reload, sender=None):
        return SessionService(self.store, sender or StubSender(), None,
                              self.config, None, None, reload)

    def test_an_idle_session_that_consumes_its_signal_is_reloaded(self):
        reload = StubReload(consumed=["pi-idle"])
        reply = self.service(reload).reload()
        self.assertEqual(reply["reloaded"], ["pi-idle"])
        self.assertNotIn({"id": "pi-idle", "reason": "not-idle"},
                         reply["skipped"])
        self.assertEqual(reload.signals, [("pi-idle", "tok")])
        record = self.store.get("pi-idle")
        self.assertEqual(reload.runs, [("pi-idle", record.id,
                                       record.generation)],
                         "the request names the run, not only the name")

    def test_a_busy_session_is_skipped_and_nothing_retries_it(self):
        reload = StubReload(consumed=["pi-idle"])
        reply = self.service(reload).reload()
        self.assertTrue(reply["deferred"])
        self.assertIn({"id": "pi-busy", "reason": "not-idle"},
                      reply["skipped"])
        self.assertIn({"id": "pi-waiting", "reason": "not-idle"},
                      reply["skipped"])
        self.assertEqual(reply["reloaded"], ["pi-idle"])
        self.assertEqual([name for name, _token in reload.signals],
                         ["pi-idle"])

    def test_a_session_without_a_conversation_is_not_reloadable(self):
        reply = self.service(StubReload(consumed=["pi-idle"])).reload()
        self.assertIn({"id": "pi-headless", "reason": "not-reloadable"},
                      reply["skipped"])

    def test_an_unconsumed_signal_falls_back_to_typing_the_command(self):
        reload = StubReload(claimed=True)
        sender = StubSender(store=self.store)
        reply = self.service(reload, sender).reload()
        self.assertEqual(reload.claimed, [("pi-idle", "tok")])
        self.assertEqual(sender.sent, [("pi-idle", b"/reload\r")])
        self.assertEqual(reply["reloaded"], ["pi-idle"])

    def test_a_request_consumed_at_the_deadline_is_not_typed_into(self):
        reload = StubReload(late_consumed=["pi-idle"])
        sender = StubSender(store=self.store)
        reply = self.service(reload, sender).reload()
        self.assertEqual(sender.sent, [])
        self.assertEqual(reply["reloaded"], ["pi-idle"])
        self.assertNotIn("pi-idle",
                         [entry["id"] for entry in reply["skipped"]])

    def test_a_session_that_went_busy_during_the_grace_is_not_typed_into(self):
        reload = StubReload(claimed=True)

        class Busying(StubSender):
            def __init__(self, store):
                super().__init__(store=store)

        sender = Busying(self.store)
        original = reload.await_consumed

        def await_and_busy(names, tokens):
            self.store.publish("pi-idle", "busy")
            return original(names, tokens)

        reload.await_consumed = await_and_busy
        reply = self.service(reload, sender).reload()
        self.assertEqual(sender.sent, [])
        self.assertIn({"id": "pi-idle", "reason": "not-idle"},
                      reply["skipped"])
        self.assertEqual(reply["reloaded"], [])
        self.assertTrue(reply["deferred"])

    def test_a_failed_fallback_is_reported_not_raised(self):
        reply = self.service(StubReload(claimed=True),
                             StubSender(["pi-idle"], store=self.store)).reload()
        self.assertEqual(reply["reloaded"], [])
        self.assertIn({"id": "pi-idle", "reason": "write-failed"},
                      reply["skipped"])

    def test_a_relay_that_never_answers_is_reported_not_raised(self):
        reply = self.service(StubReload(claimed=True),
                             StubSender(raising=["pi-idle"], store=self.store)).reload()
        self.assertEqual(reply["reloaded"], [])
        self.assertIn({"id": "pi-idle", "reason": "write-failed"},
                      reply["skipped"])

    def test_an_unwritable_signal_is_reported_and_never_typed_into(self):
        sender = StubSender(store=self.store)
        reply = self.service(StubReload(write_failed=["pi-idle"]),
                             sender).reload()
        self.assertEqual(sender.sent, [])
        self.assertIn({"id": "pi-idle", "reason": "write-failed"},
                      reply["skipped"])

    def test_a_named_round_touches_only_the_names_given(self):
        reserve(self.store, "pi-other", file="/conv/other.jsonl")
        reply = self.service(StubReload(consumed=["pi-other"])).reload(
            ["pi-other"])
        self.assertEqual(reply["reloaded"], ["pi-other"])
        self.assertEqual(reply["skipped"], [])
        self.assertFalse(reply["deferred"])

    def test_an_unknown_requested_name_is_answered_not_dropped(self):
        reply = self.service(StubReload()).reload(["pi-nowhere"])
        self.assertEqual(reply["reloaded"], [])
        self.assertEqual(reply["skipped"], [{"id": "pi-nowhere",
                                             "reason": "unknown"}])

    def test_two_rounds_never_overlap(self):
        import threading
        reload = StubReload(consumed=["pi-idle"])
        service = self.service(reload)
        first = threading.Thread(target=service.reload)
        second = threading.Thread(target=service.reload)
        first.start()
        first.join()
        second.start()
        second.join()
        self.assertFalse(reload.overlapped)
        self.assertEqual(reload.entries, 2)

    def test_a_round_that_holds_the_lock_keeps_the_other_out(self):
        import threading
        reload = StubReload(consumed=["pi-idle"])
        entered = threading.Event()
        release = threading.Event()
        original = reload.await_consumed

        failures = []

        def slow(names, tokens):
            entered.set()
            release.wait(2.0)
            return original(names, tokens)

        def round_():
            try:
                service.reload()
            except Exception as exc:  # a stub mismatch must fail the test
                failures.append(exc)

        reload.await_consumed = slow
        service = self.service(reload)
        first = threading.Thread(target=round_)
        second = threading.Thread(target=round_)
        first.start()
        self.assertTrue(entered.wait(2.0), "the first round is inside")
        second.start()
        release.set()
        first.join()
        second.join()
        self.assertEqual(failures, [])
        self.assertFalse(reload.overlapped)
        self.assertEqual(reload.entries, 2, "both rounds ran")


class ActivityTests(unittest.TestCase):
    """What a hosted session may publish about the tool it is running.

    A sample names the process that sent it, so every case here starts the
    record and publishes as this process, exactly as a hosted session does.
    """

    def setUp(self):
        self.base = roots()
        self.store, self.config = store_for(self.base)
        self.record, _created = reserve(self.store)
        self.store.mark_started(self.record.id, os.getpid(),
                                ProcessIdentity.current(os.getpid()))

    def snapshot(self):
        return self.store.wait_snapshot("pi-a")

    def publish(self, state, seq, turn=None, aborted=None, origin=None,
                activity=None, activity_present=False, activity_base=None):
        return self.store.publish("pi-a", state, seq, os.getpid(), aborted,
                                  turn, None, origin, activity,
                                  activity_present, activity_base)

    def sample(self, seq, tool="bash", detail=None, state="busy", turn=1,
               activity_base=None, key="pi-a"):
        """One command sample, fenced by the publication it belongs to."""
        return self.store.publish(
            key, state, seq, os.getpid(), None, turn, None, None,
            None if tool is None else {"id": seq, "tool": tool,
                                       "detail": detail},
            True, activity_base)

    def show(self, seq, tool="bash", detail=None, state="busy", turn=1):
        """An accepted publication, then a sample of the command it runs."""
        self.assertTrue(self.publish(state, seq, turn))
        return self.sample(seq + 1, tool, detail, state, turn, seq)

    def test_a_sample_names_the_command_of_its_run(self):
        self.show(1, "bash", "make")
        activity = self.snapshot()["activity"]
        self.assertEqual(activity["detail"], "make")
        self.assertEqual(activity["run"], 1, "the daemon attributes the run")

    def test_a_sample_advances_the_sequence_but_never_the_run(self):
        self.show(1, "bash", "make")
        self.sample(3, "read", "a.ts", activity_base=1)
        snapshot = self.snapshot()
        self.assertEqual(snapshot["seq"], 3)
        self.assertEqual(snapshot["run"], 1, "a sample starts no run")
        self.assertEqual(snapshot["activity"]["detail"], "a.ts")

    def test_a_sample_without_a_pid_is_refused(self):
        self.publish("busy", 1, 1)
        self.assertFalse(self.store.publish(
            "pi-a", "busy", 2, None, None, 1,
            activity={"id": 1, "tool": "bash"},
            activity_present=True, activity_base=1))
        self.assertIsNone(self.snapshot()["activity"])

    def test_a_sample_from_another_process_is_refused(self):
        self.publish("busy", 1, 1)
        self.assertFalse(self.store.publish(
            "pi-a", "busy", 2, os.getpid() + 1, None, 1,
            activity={"id": 1, "tool": "bash"},
            activity_present=True, activity_base=1))
        self.assertIsNone(self.snapshot()["activity"])

    def test_a_sample_outside_its_base_is_refused(self):
        self.publish("busy", 1, 1)
        self.assertFalse(self.sample(2, activity_base=0))
        self.assertIsNone(self.snapshot()["activity"])

    def test_a_sample_cannot_reopen_a_settled_run(self):
        self.publish("busy", 1, 1)
        self.publish("idle", 2, 1, origin="settled")
        self.assertFalse(self.sample(3, activity_base=2))
        self.assertIsNone(self.snapshot()["activity"])

    def test_a_sample_of_another_turn_is_refused(self):
        self.publish("busy", 1, 1)
        self.assertFalse(self.sample(2, turn=2, activity_base=1))
        self.assertIsNone(self.snapshot()["activity"])

    def test_a_sample_outside_a_working_state_is_refused(self):
        self.publish("idle", 1, 1)
        self.assertFalse(self.sample(2, activity_base=1))
        self.assertIsNone(self.snapshot()["activity"])

    def test_an_ordinary_publication_never_installs_a_preview(self):
        # An older publisher names its command on the ordinary publication,
        # where it carries no fence: it is dropped, never bound to a run.
        self.assertTrue(self.publish(
            "busy", 1, 1, activity={"id": 1, "tool": "bash",
                                    "detail": "unfenced"},
            activity_present=True))
        self.assertIsNone(self.snapshot()["activity"])

    def test_a_legacy_busy_publish_opens_a_run_without_its_preview(self):
        self.publish("busy", 1, 1)
        self.publish("idle", 2, 1, origin="settled")
        self.publish("busy", 3, 1,
                     activity={"id": 9, "tool": "bash", "detail": "late"},
                     activity_present=True)
        snapshot = self.snapshot()
        self.assertIsNone(snapshot["activity"],
                          "a preview without a fence is never installed")
        self.assertEqual(snapshot["run"], 2, "the run it opened is its own")

    def test_an_unstamped_publication_invalidates_the_activity_base(self):
        self.publish("busy", 1, 1)
        self.publish("busy", None, 1)
        self.assertFalse(self.sample(2, activity_base=1))
        self.assertIsNone(self.snapshot()["activity"],
                          "the previous fence is gone")

    def test_an_idle_and_a_new_turn_clear_the_command(self):
        self.show(1, "bash")
        self.assertEqual(self.snapshot()["activity"]["tool"], "bash")
        self.publish("idle", 3, 1)
        self.assertIsNone(self.snapshot()["activity"])
        self.show(4, "read")
        self.assertEqual(self.snapshot()["activity"]["tool"], "read")
        self.publish("busy", 6, 2)
        self.assertIsNone(self.snapshot()["activity"],
                          "a new turn names nothing running")

    def test_an_explicit_clear_empties_the_record(self):
        self.show(1, "bash")
        self.assertTrue(self.sample(3, tool=None, activity_base=1))
        self.assertIsNone(self.snapshot()["activity"])

    def test_a_sample_leaves_the_lifecycle_timestamps_alone(self):
        self.publish("busy", 1, 1)
        before = dict(self.store.run_state("pi-a"))
        self.sample(2, "bash", "make", activity_base=1)
        after = self.store.run_state("pi-a")
        self.assertEqual(after["changed"], before["changed"],
                         "a preview is not a lifecycle change")
        self.assertEqual(after["seq"], 2, "its sequence still moves")

    def test_a_replacement_generation_starts_without_activity(self):
        self.show(1, "bash")
        self.store.finish(self.record.id, "exit", 0)
        second, _created = reserve(self.store)
        self.assertIsNone(self.store.wait_snapshot("pi-a")["activity"])
        self.assertEqual(second.name, "pi-a")

    def test_a_command_preview_never_reaches_a_durable_record(self):
        marker = "sentinel-command-preview"
        self.show(1, "bash", marker)
        self.assertEqual(self.snapshot()["activity"]["detail"], marker)
        state_file = os.path.join(self.base[0], "runs",
                                  self.record.id + ".json")
        with open(state_file, "r", encoding="utf-8") as handle:
            self.assertNotIn(marker, handle.read(),
                             "the run-state file holds no command")
        with open(os.path.join(self.base[0], "sessions.json"),
                  encoding="utf-8") as handle:
            self.assertNotIn(marker, handle.read(),
                             "the registry holds no command")

    def test_recovery_does_not_restore_a_command(self):
        self.show(1, "bash", "make")
        reloaded, _config = store_for(self.base)
        self.assertIsNone(reloaded.wait_snapshot("pi-a")["activity"],
                          "a preview is live-only state")
        self.assertEqual(reloaded.wait_snapshot("pi-a")["seq"], 2,
                         "the sequence is what recovery restores")


if __name__ == "__main__":
    unittest.main(verbosity=2)
