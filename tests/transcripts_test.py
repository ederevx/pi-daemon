#!/usr/bin/env python3
"""The transcripts domain: the seven control verbs over a real indexed
conversation, the handle/session/file precedence, and every rejection.

The legacy wire suite drove these verbs through the monolith's control
port; this suite drives the new domain's operations, which is where the
same promises now live. Zero dependencies (stdlib only).
"""

import base64
import contextlib
import io
import json
import os
import shutil
import sys
import tempfile
import threading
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
from pi_daemon.sessions.error import SessionError
from pi_daemon.sessions.store import SessionStore
from pi_daemon.transcripts.operations import TranscriptOperations
from pi_daemon.transcripts.files import ConversationFiles
from pi_daemon.transcripts.retention import TranscriptRetention
from pi_daemon.transcripts.service import TranscriptService

HEADER = ('{"type":"session","version":3,"id":"wire-sess",'
          '"timestamp":"2026-01-01T00:00:00.000Z","cwd":"/home/wire"}\n')
ENTRIES = [
    '{"type":"message","id":"m1","parentId":null,'
    '"timestamp":"2026-01-01T00:00:01.000Z",'
    '"message":{"role":"user","content":"first"}}\n',
    '{"type":"message","id":"m2","parentId":"m1",'
    '"timestamp":"2026-01-01T00:00:02.000Z",'
    '"message":{"role":"assistant","content":"second"}}\n',
    '{"type":"message","id":"m3","parentId":"m2",'
    '"timestamp":"2026-01-01T00:00:03.000Z",'
    '"message":{"role":"user","content":"third"}}\n',
]

SCRATCH = tempfile.mkdtemp(prefix="pi-transcripts-")


def tearDownModule():
    ISOLATION.cleanup()
    shutil.rmtree(SCRATCH, ignore_errors=True)


def root_for():
    """One conversation store per test, so no file is shared."""
    root = tempfile.mkdtemp(dir=SCRATCH)
    os.makedirs(os.path.join(root, "--home-wire--"))
    return root


def conversation(root, name="wire"):
    path = os.path.join(root, "--home-wire--", name + ".jsonl")
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(HEADER)
        handle.writelines(ENTRIES)
    return path


def config():
    return ServiceConfig(session_store_root="")


def service_for(root, recorded=None, live=None):
    service = TranscriptService(config(), root, live or (lambda: []),
                                recorded or (lambda name: None))
    service.start()
    return service


class CatalogTest(unittest.TestCase):
    """A listing reads each conversation's header, never its entries."""

    def setUp(self):
        self.root = root_for()
        self.file = conversation(self.root)
        self.announced = {"pi-a": self.file}
        self.service = service_for(self.root,
                                   recorded=self.announced.get)
        self.catalog = self.service.catalog()

    def tearDown(self):
        self.service.stop()

    def test_a_listing_names_the_session_the_directory_and_the_age(self):
        page = self.catalog.conversations()
        self.assertEqual(len(page["conversations"]), 1)
        entry = page["conversations"][0]
        self.assertEqual(entry["sessionId"], "wire-sess")
        self.assertEqual(entry["cwd"], "/home/wire")
        self.assertEqual(entry["file"], self.file)
        self.assertIsNone(entry["entryCount"],
                          "a listing never counts entries it did not read")

    def test_a_listing_narrows_to_one_directory(self):
        self.assertEqual(
            len(self.catalog.conversations(dir_="/home/wire")["conversations"]),
            1)
        self.assertEqual(
            self.catalog.conversations(dir_="/elsewhere")["conversations"], [])

    def test_a_session_resolves_by_full_id_and_unique_prefix(self):
        self.assertEqual(self.catalog.resolve("wire-sess")["file"], self.file)
        self.assertEqual(self.catalog.resolve("wire-")["file"], self.file)

    def test_an_unknown_session_resolves_to_nothing(self):
        with self.assertRaises(Exception):
            self.catalog.resolve("absent")


class FilesTest(unittest.TestCase):
    """Containment and one lock per conversation: all the store asks of it."""

    def setUp(self):
        self.root = root_for()
        self.file = conversation(self.root)
        self.files = ConversationFiles(self.root)

    def test_the_store_serves_only_files_inside_it(self):
        self.assertTrue(self.files.owns(self.file))
        outside = os.path.join(SCRATCH, "outside-%s.jsonl" % os.getpid())
        with open(outside, "w", encoding="utf-8") as handle:
            handle.write(HEADER)
        self.assertFalse(self.files.owns(outside))
        self.assertFalse(self.files.owns("relative.jsonl"))
        self.assertFalse(self.files.owns(os.path.join(self.root, "absent")))

    def test_a_conversation_is_contained_by_its_canonical_path(self):
        # Containment is decided on the canonical path, never on the
        # spelling the request carried into the store.
        outside = os.path.join(SCRATCH, "escape-%s.jsonl" % os.getpid())
        with open(outside, "w", encoding="utf-8") as handle:
            handle.write(HEADER)
        candidate = os.path.join(self.root, "--home-wire--", "link.jsonl")
        with open(candidate, "w", encoding="utf-8") as handle:
            handle.write(HEADER)
        self.assertTrue(self.files.owns(candidate))
        real = os.path.realpath

        def resolve(path):
            if os.path.abspath(path) == candidate:
                return outside
            return real(path)

        with mock.patch("pi_daemon.transcripts.files.os.path.realpath",
                        side_effect=resolve):
            self.assertFalse(self.files.owns(candidate))

    def test_one_conversation_holds_one_lock(self):
        self.assertIs(self.files.hold(self.file), self.files.hold(self.file))

    def test_forget_removes_only_the_legacy_sidecar(self):
        sidecar = self.file + ".idx"
        with open(sidecar, "w", encoding="utf-8") as handle:
            handle.write("{}\n")
        self.files.forget(self.file)
        self.assertFalse(os.path.exists(sidecar))
        self.assertTrue(os.path.isfile(self.file))


class LiveSetTest(unittest.TestCase):
    """The sweep must leave a live conversation alone and take a cold one
    back. The store answers with the announced file and any `--session`
    argument, and only for a record that is still live."""

    def setUp(self):
        self.root = root_for()
        self.file = conversation(self.root)
        self.state = tempfile.mkdtemp(dir=SCRATCH)
        self.store = SessionStore(os.path.join(self.state, "sessions.json"),
                                  os.path.join(self.state, "runs"),
                                  ServiceConfig()).load()

    def reserve(self, name="pi-a", argv=None, file=None):
        record, _ = self.store.reserve(
            name, "/tmp", argv or ["pi"], 80, 24, None, file, argv or ["pi"],
            {"instance": "i-1", "pid": 1, "boot": "b", "start": "s"})
        return record

    def test_a_session_argument_protects_its_file_before_it_announces(self):
        self.reserve(argv=["pi", "--session", self.file])
        self.assertIn(self.file, self.store.live_files())

    def test_an_announced_file_is_protected(self):
        self.reserve()
        self.store.announce("pi-a", self.file)
        self.assertIn(self.file, self.store.live_files())

    def test_a_finished_session_no_longer_protects_its_file(self):
        record = self.reserve(argv=["pi", "--session", self.file])
        self.store.announce("pi-a", self.file)
        self.store.finish(record.id, "exit", 0)
        self.assertNotIn(self.file, self.store.live_files())

    def test_an_explicit_root_still_refuses_a_file_outside_it(self):
        outside = os.path.join(self.root, "..", "outside.jsonl")
        with open(outside, "w", encoding="utf-8") as handle:
            handle.write(HEADER)
        service = service_for(self.root)
        self.assertFalse(service.owns(os.path.abspath(outside)))
        service.stop()


class RetentionTest(unittest.TestCase):
    """The age window: what it takes, what it keeps, and the order it keeps it."""

    NOW = 1700000000
    HOUR_NS = 3600 * 10 ** 9

    def setUp(self):
        self.root = root_for()
        self.file = conversation(self.root)
        self.settings = ServiceConfig()
        self.store = SessionStore(os.path.join(self.root, "registry.json"),
                                  os.path.join(self.root, "runs"),
                                  self.settings).load()
        self.back("pi-wire")
        self.service = self.serve()
        self.retention = self.service.retention()

    def tearDown(self):
        self.service.stop()

    def serve(self, **overrides):
        service = TranscriptService(
            ServiceConfig(**overrides),
            self.root, self.store.live_files, lambda name: None, None,
            self.store.stopped_holder, self.store.collect_unheld,
            self.store.prune_records, self.store.held_files)
        service.start()
        return service

    def unbacked(self, **overrides):
        """A daemon whose own store backs nothing, declared to clean pi's
        /resume entries too; the fixture's record is another daemon's."""
        store = SessionStore(os.path.join(self.root, "unbacked.json"),
                             os.path.join(self.root, "unbacked-runs"),
                             self.settings).load()
        service = TranscriptService(
            ServiceConfig(transcript_gc_unbacked=True, **overrides),
            self.root, store.live_files, lambda name: None, None,
            store.stopped_holder, store.collect_unheld, store.prune_records,
            store.held_files)
        service.start()
        self.addCleanup(service.stop)
        return store, service

    def back(self, name, file=None):
        """A stopped record backing a conversation: the daemon's evidence
        that it owns the file it would delete."""
        record, _created = self.store.reserve(
            name, "/home/wire", ["pi"], 80, 24, {},
            file if file is not None else self.file, [], {})
        self.store.finish(record.id, "exit", 0)
        return record

    def stamp(self, mtime_ns):
        os.utime(self.file, ns=(mtime_ns, mtime_ns))

    def aged(self, hours):
        self.stamp(self.NOW * 10 ** 9 - int(hours * self.HOUR_NS))

    def paths(self, candidates):
        return [candidate["path"] for candidate in candidates]

    def review(self):
        return self.retention.preview(self.NOW)

    def require_removal(self):
        """Skip a case that needs a real candidate and a real removal.

        Removal is descriptor-relative and refuses where the platform has no
        such operation, so the contract those cases assert cannot be shown
        here; the fail-closed contract has its own case below.
        """
        if not self.retention.supported():
            self.skipTest(
                "unsupported: descriptor-relative transcript removal")

    # -- the boundary ------------------------------------------------------

    def test_the_window_boundary_is_inclusive(self):
        self.require_removal()
        self.aged(168)
        self.assertEqual(self.paths(self.review()),
                         [os.path.join("--home-wire--", "wire.jsonl")])
        self.stamp(self.NOW * 10 ** 9 - 168 * self.HOUR_NS + 1)
        self.assertEqual(self.review(), [])

    def test_a_zero_window_deletes_nothing(self):
        self.aged(1000)
        service = self.serve(gc_idle_hours=0.0)
        try:
            self.assertEqual(service.retention().preview(self.NOW), [])
            self.assertEqual(service.retention().apply(self.review(),
                                                       self.NOW)["deleted"], [])
            self.assertTrue(os.path.isfile(self.file))
        finally:
            service.stop()

    def test_a_file_without_a_session_header_is_kept(self):
        other = os.path.join(self.root, "--home-wire--", "notes.jsonl")
        with open(other, "w", encoding="utf-8") as handle:
            handle.write("not a conversation\n")
        os.utime(other, ns=(self.NOW * 10 ** 9 - 1000 * self.HOUR_NS,) * 2)
        self.assertEqual(self.review(), [])

    def test_a_conversation_no_stopped_record_backs_is_kept(self):
        self.aged(1000)
        os.unlink(os.path.join(self.root, "registry.json"))
        store = SessionStore(os.path.join(self.root, "registry.json"),
                             os.path.join(self.root, "runs"),
                             self.settings).load()
        service = TranscriptService(
            self.settings, self.root, store.live_files, lambda name: None,
            None, store.stopped_holder, store.collect_unheld,
            store.prune_records)
        service.start()
        try:
            self.assertEqual(service.retention().preview(self.NOW), [])
            self.assertTrue(os.path.isfile(self.file))
        finally:
            service.stop()

    # -- the declared root -------------------------------------------------

    def test_a_declared_root_keeps_an_unbacked_conversation(self):
        self.require_removal()
        self.aged(1000)
        review = self.review()
        store = SessionStore(os.path.join(self.root, "empty.json"),
                             os.path.join(self.root, "empty-runs"),
                             self.settings).load()
        service = TranscriptService(
            ServiceConfig(transcript_gc_automatic=True,
                          transcript_gc_exclusive=True),
            self.root, store.live_files, lambda name: None, None,
            store.stopped_holder, store.collect_unheld, store.prune_records)
        service.start()
        self.addCleanup(service.stop)
        retention = service.retention()
        self.assertEqual(retention.preview(self.NOW), [])
        self.assertEqual(retention.apply(review, self.NOW)["deleted"], [])
        self.assertEqual(retention.sweep(self.NOW)["deleted"], [])
        self.assertTrue(os.path.isfile(self.file))

    def test_a_declared_unbacked_sweep_takes_a_resume_conversation(self):
        self.require_removal()
        self.aged(168)
        sidecar = self.file + ".idx"
        with open(sidecar, "w", encoding="utf-8") as handle:
            handle.write("{}\n")
        _store, service = self.unbacked()
        wire = os.path.join("--home-wire--", "wire.jsonl")
        review = service.retention().preview(self.NOW)
        self.assertEqual(self.paths(review), [wire])
        self.assertEqual(service.retention().apply(review, self.NOW)["deleted"],
                         [wire])
        self.assertFalse(os.path.exists(self.file))
        self.assertFalse(os.path.exists(sidecar))
        self.assertIsNotNone(self.store.get("pi-wire"))
        fresh = conversation(self.root, "fresh")
        stamp = self.NOW * 10 ** 9 - 168 * self.HOUR_NS + 1
        os.utime(fresh, ns=(stamp, stamp))
        self.assertEqual(service.retention().preview(self.NOW), [])

    def test_the_unbacked_declaration_keeps_a_held_conversation(self):
        self.require_removal()
        self.aged(400)
        store, service = self.unbacked()
        review = service.retention().preview(self.NOW)
        store.reserve("pi-live", "/home/wire", ["pi"], 80, 24, {},
                      self.file, [], {})
        self.assertEqual(service.retention().preview(self.NOW), [])
        self.assertEqual(service.retention().apply(review, self.NOW)["deleted"],
                         [])
        self.assertTrue(os.path.isfile(self.file))

    def test_the_unbacked_declaration_keeps_an_unsealed_runs_conversation(self):
        self.require_removal()
        self.aged(400)
        store, service = self.unbacked()
        record, _created = store.reserve(
            "pi-live", "/home/wire", ["pi"], 80, 24, {}, self.file, [], {})
        store.publish("pi-live", "busy")
        store.recover("i-2", skip=[record.id])
        self.assertEqual(service.retention().sweep(self.NOW)["deleted"], [])
        self.assertTrue(os.path.isfile(self.file))

    def test_a_launch_still_choosing_holds_every_unbacked_conversation(self):
        self.require_removal()
        self.aged(400)
        store, service = self.unbacked()
        review = service.retention().preview(self.NOW)
        store.reserve("pi-pick", "/home/wire", ["pi", "--resume"], 80, 24,
                      {}, None, [], {})
        self.assertEqual(service.retention().apply(review, self.NOW)["deleted"],
                         [])
        self.assertTrue(os.path.isfile(self.file))

    def test_the_unbacked_declaration_keeps_linked_conversations(self):
        self.require_removal()
        slug = os.path.join(self.root, "--home-wire--")
        twin = os.path.join(slug, "twin.jsonl")
        os.link(self.file, twin)
        self.aged(400)
        _store, service = self.unbacked()
        self.assertEqual(service.retention().preview(self.NOW), [])
        os.unlink(twin)
        alias = os.path.join(slug, "alias.jsonl")
        with open(alias, "w", encoding="utf-8") as handle:
            handle.write(HEADER)
            handle.writelines(ENTRIES)
        os.utime(alias, ns=(self.NOW * 10 ** 9 - 400 * self.HOUR_NS,) * 2)
        directory = os.path.join(self.root, "--alias--")
        os.mkdir(directory)
        inside = os.path.join(directory, "nested.jsonl")
        with open(inside, "w", encoding="utf-8") as handle:
            handle.write(HEADER)
            handle.writelines(ENTRIES)
        os.utime(inside, ns=(self.NOW * 10 ** 9 - 400 * self.HOUR_NS,) * 2)
        real = os.path.islink

        def linked(path):
            if os.path.abspath(path) in (alias, directory):
                return True
            return real(path)

        with mock.patch("os.path.islink", side_effect=linked):
            self.assertEqual(
                self.paths(service.retention().preview(self.NOW)),
                [os.path.join("--home-wire--", "wire.jsonl")])

    def test_a_zero_window_keeps_unbacked_conversations(self):
        self.require_removal()
        self.aged(1000)
        _store, service = self.unbacked()
        review = service.retention().preview(self.NOW)
        _other, zero = self.unbacked(gc_idle_hours=0.0)
        self.assertEqual(zero.retention().preview(self.NOW), [])
        self.assertEqual(zero.retention().apply(review, self.NOW)["deleted"],
                         [])
        self.assertTrue(os.path.isfile(self.file))

    def test_the_unbacked_declaration_never_arms_the_timer(self):
        for overrides in ({"transcript_gc_unbacked": True},
                          {"transcript_gc_unbacked": True,
                           "transcript_gc_automatic": True},
                          {"transcript_gc_unbacked": True,
                           "transcript_gc_exclusive": True}):
            service = self.serve(**overrides)
            try:
                self.assertEqual(service.retention()._interval, 0)
            finally:
                service.stop()
        _store, armed = self.unbacked(transcript_gc_automatic=True,
                                      transcript_gc_exclusive=True)
        self.assertGreater(armed.retention()._interval, 0)
        self.require_removal()
        self.aged(400)
        self.assertEqual(
            armed.retention().sweep(self.NOW)["deleted"],
            [os.path.join("--home-wire--", "wire.jsonl")])

    def test_the_unbacked_declaration_still_prunes_a_backed_record(self):
        self.require_removal()
        self.aged(200)
        service = self.serve(transcript_gc_unbacked=True)
        self.addCleanup(service.stop)
        review = service.retention().preview(self.NOW)
        self.assertEqual(len(review), 1)
        self.assertEqual(service.retention().apply(review, self.NOW)["deleted"],
                         [os.path.join("--home-wire--", "wire.jsonl")])
        self.assertEqual(self.store.snapshot(include_stopped=True), [])

    def test_a_declared_root_still_keeps_a_live_conversation(self):
        self.aged(1000)
        held = {self.file}
        service = TranscriptService(
            ServiceConfig(transcript_gc_exclusive=True),
            self.root, lambda: held, lambda name: None, None,
            self.store.stopped_holder, self.store.collect_unheld,
            self.store.prune_records)
        service.start()
        try:
            self.assertEqual(service.retention().preview(self.NOW), [])
        finally:
            service.stop()

    def test_a_declared_root_still_collects_a_backed_conversation(self):
        self.require_removal()
        self.aged(168)
        service = self.serve(gc_idle_hours=168.0,
                             transcript_gc_exclusive=True)
        self.addCleanup(service.stop)
        self.assertEqual(self.paths(service.retention().preview(self.NOW)),
                         [os.path.join("--home-wire--", "wire.jsonl")])
        self.assertEqual(service.retention().sweep(self.NOW)["deleted"],
                         [os.path.join("--home-wire--", "wire.jsonl")])
        self.assertFalse(os.path.isfile(self.file))

    # -- the removal -------------------------------------------------------

    def test_preview_keeps_everything_and_apply_takes_file_sidecar_and_record(self):
        self.require_removal()
        self.aged(168)
        sidecar = self.file + ".idx"
        with open(sidecar, "w", encoding="utf-8") as handle:
            handle.write("{}\n")
        review = self.review()
        self.assertTrue(os.path.isfile(self.file))
        self.assertEqual(self.retention.apply(review, self.NOW)["deleted"],
                         [review[0]["path"]])
        self.assertFalse(os.path.exists(self.file))
        self.assertFalse(os.path.exists(sidecar))
        self.assertEqual(self.store.snapshot(include_stopped=True), [])

    def test_a_conversation_a_live_run_holds_is_kept(self):
        self.require_removal()
        self.aged(200)
        review = self.review()
        self.back("pi-held")
        record = self.store.get("pi-held")
        self.store.reserve("pi-held", "/home/wire", ["pi"], 80, 24, {},
                           self.file, [], {})
        self.assertTrue(self.store.get("pi-held").live())
        self.assertEqual(self.retention.preview(self.NOW), [])
        self.assertEqual(self.retention.apply(review, self.NOW)["deleted"], [])
        self.assertTrue(os.path.isfile(self.file))
        self.assertIsNotNone(self.store.get(record.name))

    def test_a_conversation_rewritten_after_the_preview_is_kept(self):
        self.require_removal()
        self.aged(200)
        review = self.review()
        with open(self.file, "a", encoding="utf-8") as handle:
            handle.write(ENTRIES[0])
        self.assertEqual(self.retention.apply(review, self.NOW)["deleted"], [])
        self.assertTrue(os.path.isfile(self.file))

    def test_a_preview_path_outside_the_store_deletes_nothing(self):
        self.require_removal()
        self.aged(200)
        outside = os.path.join(SCRATCH, "elsewhere.jsonl")
        with open(outside, "w", encoding="utf-8") as handle:
            handle.write(HEADER)
        reply = self.retention.apply(
            [dict(self.review()[0], path=os.path.join("..", "elsewhere.jsonl"))],
            self.NOW)
        self.assertEqual(reply["deleted"], [])
        self.assertTrue(os.path.isfile(outside))

    def test_automatic_sweeping_needs_both_declarations(self):
        both = self.serve(transcript_gc_automatic=True,
                          transcript_gc_exclusive=True)
        try:
            self.assertGreater(both.retention()._interval, 0,
                               "an exclusive declaration arms the sweep")
        finally:
            both.stop()
        for overrides in ({"transcript_gc_automatic": True},
                          {"transcript_gc_exclusive": True}):
            single = self.serve(**overrides)
            try:
                self.assertEqual(single.retention()._interval, 0,
                                 "one flag alone leaves the store alone")
            finally:
                single.stop()

    def test_a_sweep_takes_one_bounded_oldest_first_batch(self):
        self.require_removal()
        names = ["a", "b", "c"]
        for name in names:
            path = conversation(self.root, name)
            self.back("pi-" + name, path)
            mtime = self.NOW * 10 ** 9 - (400 - names.index(name)) * self.HOUR_NS
            os.utime(path, ns=(mtime, mtime))
        self.aged(400)
        service = self.serve(transcript_gc_batch=2)
        try:
            deleted = service.retention().sweep(self.NOW)["deleted"]
            self.assertEqual(len(deleted), 2)
            self.assertIn("a.jsonl", deleted[0])
        finally:
            service.stop()

    def test_an_unremovable_file_does_not_hold_the_batch(self):
        self.require_removal()
        paths = {}
        for age, name in enumerate(("x", "a", "b")):
            paths[name] = conversation(self.root, name)
            self.back("pi-" + name, paths[name])
            mtime = self.NOW * 10 ** 9 - (400 - age) * self.HOUR_NS
            os.utime(paths[name], ns=(mtime, mtime))
        service = self.serve(transcript_gc_batch=1)
        self.addCleanup(service.stop)
        retention = service.retention()
        collect, owns = retention._collect, retention._owns

        def undecidable(file):
            if file == paths["x"]:
                raise RuntimeError("a candidate this host cannot judge")
            return owns(file)

        def refusing(files, remove):
            if paths["a"] in files:
                raise RuntimeError("a candidate this host cannot take")
            return collect(files, remove)

        retention._owns = undecidable
        retention._collect = refusing
        with contextlib.redirect_stderr(io.StringIO()) as errors:
            deleted = retention.sweep(self.NOW)["deleted"]
        self.assertEqual(len(deleted), 1,
                         "the bound counts what went, not what was tried")
        self.assertIn("b.jsonl", deleted[0])
        for name in ("x", "a"):
            self.assertTrue(os.path.isfile(paths[name]), name)
        self.assertFalse(os.path.exists(paths["b"]))
        self.assertIn("cannot judge", errors.getvalue(),
                      "a file it cannot judge is kept and named")
        self.assertIn("cannot take", errors.getvalue(),
                      "a candidate it cannot take is kept and named")

    def test_the_timer_survives_a_failing_sweep(self):
        calls = []
        passes = threading.Event()

        def failing(now=None):
            calls.append(1)
            if len(calls) >= 3:
                passes.set()
            raise RuntimeError("a pass that cannot finish")

        self.require_removal()
        # Armed here, never by the fixture: one interval, one thread.
        retention = TranscriptRetention(
            self.service._files, self.service.catalog(), self.root,
            self.store.held_files, self.store.collect_unheld,
            self.store.prune_records, self.store.stopped_holder,
            self.settings.gc_idle_hours, interval=0.01)
        self.addCleanup(retention.stop)
        retention.sweep = failing
        with contextlib.redirect_stderr(io.StringIO()) as errors:
            retention.start()
            try:
                self.assertTrue(passes.wait(5),
                                "the timer stopped after a failing pass")
            finally:
                retention.stop()
        self.assertGreaterEqual(len(calls), 3)
        self.assertIn("RuntimeError: a pass that cannot finish",
                      errors.getvalue(),
                      "a failed pass is named in the journal")

    # -- the hold ----------------------------------------------------------

    def test_the_sweep_keeps_an_unsealed_runs_conversation(self):
        self.require_removal()
        path = conversation(self.root, "unsealed")
        record, _created = self.store.reserve(
            "pi-unsealed", "/home/wire", ["pi"], 80, 24, {}, path, [], {})
        self.store.publish("pi-unsealed", "busy")
        # Recovery skipped the run it could not prove gone: it is exited and
        # unsealed, so the file it backs is one nothing has accounted for.
        self.store.recover("i-2", skip=[record.id])
        mtime = self.NOW * 10 ** 9 - 1000 * self.HOUR_NS
        os.utime(path, ns=(mtime, mtime))
        self.assertEqual(self.review(), [])
        self.assertEqual(self.retention.sweep(self.NOW)["deleted"], [])
        self.assertTrue(os.path.isfile(path))

    # -- the interlock -----------------------------------------------------

    def test_a_preview_pages_against_the_reply_budget(self):
        self.require_removal()
        for name in ("a", "b", "c"):
            path = conversation(self.root, name)
            self.back("pi-" + name, path)
            os.utime(path, ns=(self.NOW * 10 ** 9 - 300 * self.HOUR_NS,) * 2)
        self.aged(300)
        service = self.serve(frame_bytes=1250)
        self.addCleanup(service.stop)
        ops = TranscriptOperations(service)
        seen, offset = 0, 0
        pages = 0
        while offset is not None:
            reply = ops.handlers()["transcript-gc-preview"]({"offset": offset})
            self.assertTrue(reply["ok"], reply)
            self.assertEqual(len(reply["candidates"]), 1)
            seen += len(reply["candidates"])
            pages += 1
            offset = reply["next"]
        self.assertEqual((seen, pages), (4, 4))

    def test_a_candidate_too_large_for_a_reply_is_refused_not_repeated(self):
        self.require_removal()
        self.aged(300)
        service = self.serve()
        self.addCleanup(service.stop)
        ops = TranscriptOperations(service)
        with mock.patch.object(service, "budget", return_value=10):
            reply = ops.handlers()["transcript-gc-preview"]({"offset": 0})
        self.assertEqual(reply, {"ok": False, "error": "bad-request"})

    def test_an_apply_reply_names_positions_not_paths(self):
        self.require_removal()
        self.aged(300)
        service = self.serve()
        self.addCleanup(service.stop)
        ops = TranscriptOperations(service)
        review = service.retention().preview(self.NOW)
        reply = ops.handlers()["transcript-gc-apply"](
            {"candidates": review[:1]})
        self.assertTrue(reply["ok"], reply)
        self.assertEqual(reply["outcomes"], [1])
        self.assertNotIn("results", reply)
        self.assertFalse(os.path.exists(self.file))

    def test_a_malformed_candidate_is_refused_before_anything_is_deleted(self):
        self.require_removal()
        self.aged(300)
        service = self.serve()
        self.addCleanup(service.stop)
        ops = TranscriptOperations(service)
        review = service.retention().preview(self.NOW)
        reply = ops.handlers()["transcript-gc-apply"](
            {"candidates": [None, review[0]]})
        self.assertEqual(reply, {"ok": False, "error": "bad-request"})
        self.assertTrue(os.path.isfile(self.file))

    def test_a_platform_without_descriptor_removal_deletes_nothing(self):
        self.aged(300)
        with mock.patch.object(os, "supports_dir_fd", set()):
            self.assertEqual(self.retention.preview(self.NOW), [])
            self.assertEqual(self.retention.apply(
                [{"path": os.path.join("--home-wire--", "wire.jsonl")}],
                self.NOW)["deleted"], [])
        self.assertTrue(os.path.isfile(self.file))

    def test_a_revive_of_a_recorded_conversation_that_is_gone_is_refused(self):
        os.unlink(self.file)
        with self.assertRaises(SessionError) as caught:
            self.back("pi-wire")
        self.assertEqual(caught.exception.code, "no-file")

    def test_a_reservation_cannot_land_inside_the_removal(self):
        self.require_removal()
        inside, proceed = threading.Event(), threading.Event()
        outcome = {}

        def remove(files):
            inside.set()
            proceed.wait(5)
            os.unlink(self.file)
            return files

        def attempt():
            try:
                self.back("pi-wire")
            except SessionError as error:
                outcome["error"] = error.code

        worker = threading.Thread(
            target=lambda: outcome.update(
                removed=self.store.collect_unheld([self.file], remove)))
        worker.start()
        self.assertTrue(inside.wait(5))
        racer = threading.Thread(target=attempt)
        racer.start()
        self.assertTrue(racer.is_alive(), "the store lock let a spawn in")
        proceed.set()
        worker.join(5)
        racer.join(5)
        self.assertEqual(outcome.get("removed"), [self.file])
        self.assertEqual(outcome.get("error"), "no-file")


if __name__ == "__main__":
    unittest.main(verbosity=2)
