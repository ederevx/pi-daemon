#!/usr/bin/env python3
"""The unified service: configuration, tasks, framing and the endpoint."""

import base64
import contextlib
import errno
import io
import json
import os
import shlex
import shutil
import socket
import signal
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

from pi_daemon.application import DaemonApplication
from pi_daemon.atomic_state_file import AtomicStateFile
from pi_daemon.config import ServiceConfig
from pi_daemon.entry import DaemonEntry
from pi_daemon.lifecycle.error import InstanceHeldError
from pi_daemon.lifecycle.instance_coordinator import InstanceCoordinator
from pi_daemon.runtime_layout import RuntimeLayout
from pi_daemon.tasks.error import TaskError
from pi_daemon.tasks.model import DONE, Ticket
from pi_daemon.tasks.runner import TicketRunner
from pi_daemon.tasks.service import TaskService
from pi_daemon.tasks.store import TicketStore
from pi_daemon.transport.control_action import ControlAction
from pi_daemon.transport.control_endpoint import ControlEndpoint
from pi_daemon.transport.control_handshake import ControlHandshake
from pi_daemon.transport.endpoint_file import EndpointFile
from pi_daemon.transport.endpoint_probe import EndpointProbe
from pi_daemon.transport.json_line_stream import JsonLineStream
from pi_daemon.transport.rpc_codec import CAPACITY, RpcCodec
from pi_daemon.transport.rpc_error import RpcError
from pi_daemon.transport.rpc_writer import RpcWriter
from pi_daemon.wire import WireCodec

SCRATCH = tempfile.mkdtemp(prefix="pi-service-")


def tearDownModule():
    ISOLATION.cleanup()
    shutil.rmtree(SCRATCH, ignore_errors=True)


def roots():
    base = tempfile.mkdtemp(dir=SCRATCH)
    return os.path.join(base, "state"), os.path.join(base, "runtime")


def tasks_service(**overrides):
    state, runtime = roots()
    config = ServiceConfig(os.path.join(state, "x"), runtime, **overrides)
    layout = RuntimeLayout(state, runtime)
    store = TicketStore(layout.tickets_path(), layout.logs_dir(), config)
    store.load()
    runner = TicketRunner(store, config)
    return TaskService(store, runner), store, config


class ConfigTests(unittest.TestCase):
    def test_environment_beats_settings_beats_default(self):
        directory = tempfile.mkdtemp(dir=SCRATCH)
        settings = os.path.join(directory, "settings.json")
        with open(settings, "w", encoding="utf-8") as handle:
            json.dump({"daemon": {"record_cap": 9, "output_cap": 4096}}, handle)
        loaded = ServiceConfig.load(settings, environ={
            "PI_DAEMON_RECORD_CAP": "3"})
        self.assertEqual(loaded.record_cap, 3)
        self.assertEqual(loaded.output_cap, 4096)
        self.assertEqual(loaded.frame_bytes, ServiceConfig().frame_bytes)

    def test_a_flag_takes_the_two_boolean_spellings_only(self):
        for spelling, expected in (("false", False), ("0", False),
                                   ("true", True), ("1", True),
                                   (" FALSE ", False)):
            loaded = ServiceConfig.load(environ={
                "PI_DAEMON_TRANSCRIPT_INDEX": spelling})
            self.assertIs(loaded.transcript_index, expected, spelling)
        misspelled = ServiceConfig.load(environ={
            "PI_DAEMON_TRANSCRIPT_INDEX": "banana"})
        self.assertIs(misspelled.transcript_index, True)

    def test_a_json_boolean_is_a_flag_value(self):
        directory = tempfile.mkdtemp(dir=SCRATCH)
        settings = os.path.join(directory, "settings.json")
        with open(settings, "w", encoding="utf-8") as handle:
            json.dump({"piDaemon": {"transcriptIndex": False},
                       "daemon": {"transcript_index": True}}, handle)
        environ = {"PI_CODING_AGENT_DIR": directory}
        self.assertIs(ServiceConfig.load(settings, environ=environ)
                      .transcript_index, False)
        beaten = ServiceConfig.load(settings, environ={
            "PI_CODING_AGENT_DIR": directory,
            "PI_DAEMON_TRANSCRIPT_INDEX": "true"})
        self.assertIs(beaten.transcript_index, True)

    def test_a_root_that_names_nothing_is_refused_before_startup(self):
        base = tempfile.mkdtemp(dir=SCRATCH)
        layout = RuntimeLayout(os.path.join(base, "state"),
                               os.path.join(base, "runtime"))
        with self.assertRaises(ValueError):
            DaemonApplication(layout, ServiceConfig())

    def test_the_conversation_store_follows_the_given_environment(self):
        base = tempfile.mkdtemp(dir=SCRATCH)
        agent = os.path.join(base, "agent")
        app = DaemonApplication.from_environment({
            "PI_DAEMON_STATE_DIR": os.path.join(base, "state"),
            "PI_DAEMON_RUNTIME_DIR": os.path.join(base, "run"),
            "PI_CODING_AGENT_DIR": agent,
        })
        self.assertEqual(app._session_store_root,
                         os.path.join(agent, "sessions"))
        named = DaemonApplication.from_environment({
            "PI_DAEMON_STATE_DIR": os.path.join(base, "state2"),
            "PI_DAEMON_RUNTIME_DIR": os.path.join(base, "run2"),
            "PI_CODING_AGENT_DIR": agent,
            "PI_DAEMON_SESSION_STORE_ROOT": os.path.join(base, "store"),
        })
        self.assertEqual(named._session_store_root,
                         os.path.join(base, "store"))

    def test_an_agent_row_reaches_the_field_it_labels(self):
        base = tempfile.mkdtemp(dir=SCRATCH)
        agent = os.path.join(base, "agent")
        os.makedirs(agent)
        with open(os.path.join(agent, "settings.json"), "w",
                  encoding="utf-8") as handle:
            json.dump({"piDaemon": {"gcIdleHours": 12,
                                    "transcriptIndexMaxMb": 8,
                                    "reloadSignalGraceSeconds": 7,
                                    "transcriptIndex": False}}, handle)
        loaded = ServiceConfig.load(environ={"PI_CODING_AGENT_DIR": agent})
        self.assertEqual(loaded.gc_idle_hours, 12.0)
        self.assertEqual(loaded.transcript_index_max_bytes, 8 * 1048576)
        self.assertEqual(loaded.reload_grace, 7.0)
        self.assertIs(loaded.transcript_index, False)
        pinned = ServiceConfig.load(environ={
            "PI_CODING_AGENT_DIR": agent,
            "PI_DAEMON_GC_IDLE_HOURS": "3",
            "PI_PTYD_RELOAD_SIGNAL_GRACE": "4",
        })
        self.assertEqual(pinned.gc_idle_hours, 3.0)
        self.assertEqual(pinned.reload_grace, 4.0)
        # Zero is a window that disables deletion, not a value to refuse.
        self.assertEqual(ServiceConfig.load(environ={
            "PI_CODING_AGENT_DIR": agent,
            "PI_DAEMON_GC_IDLE_HOURS": "0"}).gc_idle_hours, 0.0)
        refused = ServiceConfig.load(environ={
            "PI_CODING_AGENT_DIR": agent,
            "PI_DAEMON_GC_IDLE_HOURS": "-1"})
        self.assertEqual(refused.gc_idle_hours, 12.0)

    def test_the_two_windows_resolve_independently(self):
        """One hour reaps a session; one week expires its record and store."""
        base = tempfile.mkdtemp(dir=SCRATCH)
        agent = os.path.join(base, "agent")
        os.makedirs(agent)
        defaults = ServiceConfig.load(environ={"PI_CODING_AGENT_DIR": agent})
        self.assertEqual(defaults.session_reap_idle_hours, 1.0)
        self.assertEqual(defaults.gc_idle_hours, 7 * 24.0)
        self.assertGreater(defaults.session_maintenance_interval, 0)
        with open(os.path.join(agent, "settings.json"), "w",
                  encoding="utf-8") as handle:
            json.dump({"piDaemon": {"sessionReapIdleHours": 2,
                                    "gcIdleHours": 24}}, handle)
        loaded = ServiceConfig.load(environ={"PI_CODING_AGENT_DIR": agent})
        self.assertEqual(loaded.session_reap_idle_hours, 2.0)
        self.assertEqual(loaded.gc_idle_hours, 24.0)
        # A longer store window is refused, and the next source applies.
        past = ServiceConfig.load(environ={
            "PI_CODING_AGENT_DIR": agent,
            "PI_DAEMON_GC_IDLE_HOURS": "336"})
        self.assertEqual(past.gc_idle_hours, 24.0)
        self.assertEqual(ServiceConfig.load(environ={
            "PI_CODING_AGENT_DIR": agent,
            "PI_DAEMON_SESSION_REAP_IDLE_HOURS": "0"}
        ).session_reap_idle_hours, 0.0)
        self.assertEqual(ServiceConfig.load(environ={
            "PI_CODING_AGENT_DIR": agent,
            "PI_DAEMON_SESSION_MAINTENANCE_INTERVAL": "0"}
        ).session_maintenance_interval,
            ServiceConfig().session_maintenance_interval)

    def test_an_unwritten_size_row_keeps_its_byte_default(self) -> None:
        """The default is already bytes; a missing row must not scale it."""
        base = tempfile.mkdtemp(dir=SCRATCH)
        agent = os.path.join(base, "agent")
        os.makedirs(agent)
        with open(os.path.join(agent, "settings.json"), "w",
                  encoding="utf-8") as handle:
            json.dump({"piDaemon": {}}, handle)
        loaded = ServiceConfig.load(environ={"PI_CODING_AGENT_DIR": agent})
        default = ServiceConfig()
        self.assertEqual(loaded.transcript_index_max_bytes,
                         default.transcript_index_max_bytes)
        self.assertEqual(loaded.transcript_index_max_line,
                         default.transcript_index_max_line)
        self.assertEqual(loaded.transcript_index, default.transcript_index)
        self.assertEqual(loaded.reload_grace, default.reload_grace)

    def test_a_fractional_megabyte_row_is_refused(self) -> None:
        base = tempfile.mkdtemp(dir=SCRATCH)
        agent = os.path.join(base, "agent")
        os.makedirs(agent)
        with open(os.path.join(agent, "settings.json"), "w",
                  encoding="utf-8") as handle:
            json.dump({"piDaemon": {"transcriptIndexMaxMb": 1.5}}, handle)
        loaded = ServiceConfig.load(environ={"PI_CODING_AGENT_DIR": agent})
        self.assertEqual(loaded.transcript_index_max_bytes,
                         ServiceConfig().transcript_index_max_bytes)
        exact = ServiceConfig.load(environ={
            "PI_CODING_AGENT_DIR": agent,
            "PI_DAEMON_TRANSCRIPT_INDEX_MAX_BYTES": "1572864"})
        self.assertEqual(exact.transcript_index_max_bytes, 1572864)

    def test_a_rejected_alias_falls_through_to_the_settings_value(self) -> None:
        base = tempfile.mkdtemp(dir=SCRATCH)
        agent = os.path.join(base, "agent")
        os.makedirs(agent)
        with open(os.path.join(agent, "settings.json"), "w",
                  encoding="utf-8") as handle:
            json.dump({"piDaemon": {"gcIdleHours": 30,
                                    "reloadSignalGraceSeconds": 6}}, handle)
        loaded = ServiceConfig.load(environ={
            "PI_CODING_AGENT_DIR": agent,
            "PI_DAEMON_GC_IDLE_HOURS": "-5",
            "PI_PTYD_RELOAD_SIGNAL_GRACE": "later",
        })
        self.assertEqual(loaded.gc_idle_hours, 30.0)
        self.assertEqual(loaded.reload_grace, 6.0)

    def test_a_json_boolean_is_never_a_number_row(self) -> None:
        """`true` in a numeric row is a mistake, not the number one."""
        base = tempfile.mkdtemp(dir=SCRATCH)
        agent = os.path.join(base, "agent")
        os.makedirs(agent)
        with open(os.path.join(agent, "settings.json"), "w",
                  encoding="utf-8") as handle:
            json.dump({"piDaemon": {"gcIdleHours": True,
                                    "transcriptIndexMaxMb": True}}, handle)
        loaded = ServiceConfig.load(environ={"PI_CODING_AGENT_DIR": agent})
        default = ServiceConfig()
        self.assertEqual(loaded.gc_idle_hours, default.gc_idle_hours)
        self.assertEqual(loaded.transcript_index_max_bytes,
                         default.transcript_index_max_bytes)

    def test_invalid_values_fall_through_and_zero_is_kept(self):
        loaded = ServiceConfig.load(environ={
            "PI_DAEMON_RECORD_CAP": "many",
            "PI_DAEMON_OUTPUT_CAP": "inf",
            "PI_DAEMON_BACKLOG": "0",
        })
        self.assertEqual(loaded.record_cap, ServiceConfig().record_cap)
        self.assertEqual(loaded.output_cap, ServiceConfig().output_cap)
        self.assertEqual(loaded.backlog, 0)

    def test_fractions_and_booleans_are_refused(self):
        self.assertEqual(
            ServiceConfig.load(environ={"PI_DAEMON_RECORD_CAP": "2.5"}).record_cap,
            ServiceConfig().record_cap)
        with self.assertRaises(ValueError):
            ServiceConfig.load(overrides={"record_cap": True})
        with self.assertRaises(ValueError):
            ServiceConfig.load(overrides={"record_cap": "2.5"})

    def test_a_comms_setting_that_would_stop_mail_falls_through(self):
        loaded = ServiceConfig.load(environ={
            "PI_DAEMON_COMMS_PAGE_MESSAGES": "0",
            "PI_DAEMON_COMMS_OUTBOUND_QUEUE": "0",
        })
        self.assertEqual(loaded.comms_page_messages,
                         ServiceConfig().comms_page_messages)
        self.assertEqual(loaded.comms_outbound_queue,
                         ServiceConfig().comms_outbound_queue)

    def test_comms_settings_that_disagree_are_refused(self):
        for overrides in (
                {"comms_message_ttl": 100.0, "comms_max_ttl": 10.0},
                {"comms_result_ttl": 100.0, "comms_max_ttl": 10.0},
                {"comms_payload_bytes": 4096, "frame_bytes": 4096},
                {"comms_frame_margin": 4096, "frame_bytes": 4096},
                {"comms_payload_bytes": 2000, "comms_frame_margin": 2100,
                 "frame_bytes": 4096},
                {"comms_frame_margin": 300, "comms_agent_id_limit": 128},
        ):
            with self.assertRaises(ValueError):
                ServiceConfig.load(overrides=overrides)

    def test_no_legacy_team_or_ptyd_names_are_honored(self):
        loaded = ServiceConfig.load(environ={
            "PI_PTYD_STATE_DIR": "/tmp/legacy", "PI_TEAMS_STATE_DIR": "/x"})
        self.assertEqual(loaded.state_dir, "")


class LayoutTests(unittest.TestCase):
    def test_roots_are_required_and_resolved_once(self):
        with self.assertRaises(ValueError):
            RuntimeLayout("", "/tmp/runtime")
        layout = RuntimeLayout("~/state-a", "/tmp/run-a")
        self.assertTrue(os.path.isabs(layout.state_root()))
        self.assertTrue(layout.endpoint_path().startswith(layout.runtime_root()))
        self.assertTrue(layout.tickets_path().startswith(layout.state_root()))

    def test_unsafe_domain_names_are_refused(self):
        layout = RuntimeLayout(tempfile.mkdtemp(dir=SCRATCH),
                               tempfile.mkdtemp(dir=SCRATCH))
        for name in ("", "..", "a/b"):
            with self.assertRaises(ValueError):
                layout.domain_root(name)

    def test_the_lock_path_creates_nothing(self):
        base = tempfile.mkdtemp(dir=SCRATCH)
        runtime = os.path.join(base, "run")
        layout = RuntimeLayout(os.path.join(base, "state"), runtime)
        self.assertTrue(layout.instance_lock_path().startswith(runtime))
        self.assertFalse(os.path.exists(runtime))


class AtomicFileTests(unittest.TestCase):
    def test_write_read_and_mode_at_creation(self):
        directory = tempfile.mkdtemp(dir=SCRATCH)
        path = os.path.join(directory, "state.json")
        state = AtomicStateFile(path)
        state.write_dict({"a": 1})
        self.assertEqual(state.read_dict(), {"a": 1})

    def test_a_state_file_is_private_where_modes_are_kept(self):
        if os.name != "posix":
            self.skipTest("POSIX file modes are not enforced here")
        directory = tempfile.mkdtemp(dir=SCRATCH)
        path = os.path.join(directory, "state.json")
        AtomicStateFile(path).write_dict({"a": 1})
        self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)

    def test_replacement_failure_is_raised_and_temp_removed(self):
        directory = tempfile.mkdtemp(dir=SCRATCH)
        state = AtomicStateFile(os.path.join(directory, "state.json"))
        with mock.patch("os.replace", side_effect=PermissionError("busy")):
            with self.assertRaises(PermissionError):
                state.write("payload")
        self.assertEqual(os.listdir(directory), [])


class InstanceTests(unittest.TestCase):
    def test_one_owner_per_runtime_root(self):
        path = os.path.join(tempfile.mkdtemp(dir=SCRATCH), "instance.lock")
        first, second = InstanceCoordinator(path), InstanceCoordinator(path)
        first.acquire()
        with self.assertRaises(InstanceHeldError):
            second.acquire()
        first.release()
        second.acquire()
        second.release()

    def test_a_lock_error_that_is_not_held_propagates(self):
        # Only "would block" means another instance holds the root; a
        # filesystem or node-limit refusal is a real failure, and the unit
        # may retry it.
        path = os.path.join(tempfile.mkdtemp(dir=SCRATCH), "instance.lock")
        coordinator = InstanceCoordinator(path)
        with mock.patch.object(coordinator, "_lock",
                               side_effect=OSError(errno.ENOLCK, "")):
            with self.assertRaises(OSError) as raised:
                coordinator.acquire()
        self.assertNotIsInstance(raised.exception, InstanceHeldError)

    def test_the_probe_never_creates_or_keeps_the_lock(self):
        path = os.path.join(tempfile.mkdtemp(dir=SCRATCH), "instance.lock")
        probe = InstanceCoordinator(path)
        self.assertFalse(probe.held())
        self.assertFalse(os.path.exists(path))
        holder = InstanceCoordinator(path)
        holder.acquire()
        self.assertTrue(probe.held())
        holder.release()
        self.assertFalse(probe.held())
        self.assertFalse(probe.instance())
        holder.acquire()
        holder.release()


class WireTests(unittest.TestCase):
    def test_hello_uses_the_published_contract(self):
        handshake = ControlHandshake("secret")
        greeting = handshake.authorize({"cmd": "hello", "token": "secret"})
        self.assertEqual(greeting["srv"], "pi-daemon")
        self.assertEqual(greeting["proto"], 1)
        self.assertEqual(greeting["caps"], [])
        self.assertEqual(greeting["index"], 1)
        self.assertEqual(set(greeting),
                         {"ok", "srv", "proto", "caps", "index"})
        with self.assertRaises(PermissionError):
            handshake.authorize({"cmd": "hello", "token": "wrong"})
        with self.assertRaises(PermissionError):
            handshake.authorize({"op": "hello", "token": "secret"})

    def test_the_codec_encodes_and_decodes_one_frame(self):
        codec = WireCodec()
        frame = codec.encode(codec.hello_request("secret"))
        self.assertTrue(frame.endswith(b"\n"))
        self.assertEqual(codec.decode(frame),
                         {"cmd": "hello", "token": "secret"})
        with self.assertRaises(ValueError):
            codec.decode(b"not json")

    def test_frames_are_kept_across_one_packet(self):
        left, right = socket.socketpair()
        stream = JsonLineStream(left, 1024, 4)
        try:
            right.sendall(b'{"a": 1}\n{"b": 2}\n')
            self.assertEqual(json.loads(stream.read()), {"a": 1})
            self.assertEqual(json.loads(stream.read()), {"b": 2})
        finally:
            stream.close()
            right.close()

    def test_an_oversized_frame_is_refused(self):
        left, right = socket.socketpair()
        stream = JsonLineStream(left, 16, 8)
        try:
            right.sendall(b"x" * 32)
            with self.assertRaises(ValueError):
                stream.read()
        finally:
            stream.close()
            right.close()


class BlockingConnection:
    """A peer that takes nothing until the test lets it."""

    def __init__(self):
        self.release = threading.Event()
        self.entered = threading.Event()
        self.sent = []
        self.closed = False

    def sendall(self, data):
        self.entered.set()
        self.release.wait(2.0)
        if self.closed:
            raise OSError("closed")
        self.sent.append(data)

    def shutdown(self, how):
        self.closed = True
        self.release.set()

    def close(self):
        self.closed = True
        self.release.set()


class WriterTests(unittest.TestCase):

    def writer(self, connection, **overrides):
        config = ServiceConfig.load(overrides=dict(
            {"comms_outbound_queue": 2, "stop_grace": 0.2}, **overrides))
        return RpcWriter(connection, config, RpcCodec())

    def test_a_full_queue_ends_the_connection_instead_of_blocking(self):
        connection = BlockingConnection()
        writer = self.writer(connection)
        writer.send({"jsonrpc": "2.0", "method": "a"})
        self.assertTrue(connection.entered.wait(1.0))
        writer.send({"jsonrpc": "2.0", "method": "b"})
        writer.send({"jsonrpc": "2.0", "method": "c"})
        with self.assertRaises(OSError):
            writer.send({"jsonrpc": "2.0", "method": "d"})
        self.assertTrue(connection.closed)
        writer.close()

    def test_close_waits_no_longer_than_the_grace(self):
        connection = BlockingConnection()
        writer = self.writer(connection)
        writer.send({"jsonrpc": "2.0", "method": "a"})
        started = time.monotonic()
        writer.close()
        self.assertLess(time.monotonic() - started, 1.0)
        self.assertTrue(connection.closed)

    def test_close_flushes_what_was_already_queued(self):
        connection = BlockingConnection()
        writer = self.writer(connection, stop_grace=2.0)
        writer.send({"jsonrpc": "2.0", "method": "a"})
        writer.send({"jsonrpc": "2.0", "method": "b"})
        connection.release.set()
        writer.close()
        self.assertEqual([json.loads(frame)["method"]
                          for frame in connection.sent], ["a", "b"])
        self.assertTrue(connection.closed)

    def test_a_reply_over_the_frame_limit_names_the_limit(self):
        connection = BlockingConnection()
        writer = self.writer(connection, frame_bytes=2048,
                             comms_payload_bytes=256,
                             comms_frame_margin=512)
        with self.assertRaises(RpcError) as caught:
            writer.send({"jsonrpc": "2.0", "result": "x" * 4096})
        self.assertEqual(caught.exception.code, CAPACITY)
        writer.close()

    def test_nothing_is_sent_after_overflow(self):
        connection = BlockingConnection()
        writer = self.writer(connection)
        writer.send({"jsonrpc": "2.0", "method": "a"})
        self.assertTrue(connection.entered.wait(1.0))
        writer.send({"jsonrpc": "2.0", "method": "b"})
        writer.send({"jsonrpc": "2.0", "method": "c"})
        with self.assertRaises(OSError):
            writer.send({"jsonrpc": "2.0", "method": "d"})
        connection.release.set()
        writer.close()
        self.assertEqual(connection.sent, [])


class StoreTests(unittest.TestCase):
    def test_snapshots_are_detached(self):
        service, store, _ = tasks_service()
        snapshot, _ = service.submit("pi-1", SCRATCH, "printf 'a'")
        snapshot["status"] = "tampered"
        self.assertEqual(store.snapshot_one(snapshot["id"])["status"],
                         "running")

    def test_a_running_match_is_replayed_not_duplicated(self):
        service, _, _ = tasks_service()
        first, _ = service.submit("pi-1", SCRATCH, "sleep 1")
        second, _ = service.submit("pi-1", SCRATCH, "sleep 1")
        self.assertEqual(first["id"], second["id"])
        service.cancel(first["id"])

    def test_ids_are_monotonic_across_a_reload(self):
        service, store, config = tasks_service()
        first, _ = service.submit("pi-1", SCRATCH, "true")
        service.wait(first["id"], 5)
        reloaded = TicketStore(store.log_path(first["id"]).replace(
            "logs" + os.sep + first["id"] + ".log", "tickets.json"),
            os.path.dirname(store.log_path(first["id"])), config)
        reloaded.load()
        second = reloaded.reserve("pi-1", SCRATCH, "true", 0, 32)[0]
        self.assertNotEqual(first["id"], second["id"])

    def test_running_records_become_interrupted_after_a_reload(self):
        service, store, config = tasks_service()
        ticket, _ = service.submit("pi-1", SCRATCH, "sleep 2")
        reloaded = TicketStore(store.log_path(ticket["id"]).replace(
            "logs" + os.sep + ticket["id"] + ".log", "tickets.json"),
            os.path.dirname(store.log_path(ticket["id"])), config)
        reloaded.load()
        record = reloaded.snapshot_one(ticket["id"])
        self.assertEqual(record["status"], "failed")
        self.assertIn("interrupted", record["error"])
        service.cancel(ticket["id"])

    def test_replace_all_drops_logs_and_keeps_counter_ahead(self):
        service, store, _ = tasks_service()
        old, _ = service.submit("pi-1", SCRATCH, "printf 'a'")
        service.wait(old["id"], 5)
        ticket = Ticket(ticket_id="t-9a-41", session="pi-1", cwd=SCRATCH,
                        command="true", status=DONE, created=1.0)
        store.replace_all([ticket], 42)
        self.assertIsNone(store.snapshot_one(old["id"]))
        self.assertFalse(os.path.exists(store.log_path(old["id"])))
        fresh = store.reserve("pi-1", SCRATCH, "true", 0, 32)[0]
        self.assertEqual(fresh["id"], f"t-{os.getpid()}-43")

    def test_finished_records_are_capped_with_their_logs(self):
        service, store, _ = tasks_service(record_cap=2)
        ids = []
        for _ in range(4):
            ticket, _ = service.submit("s", SCRATCH, f"printf '{time.time()}'")
            service.wait(ticket["id"], 5)
            ids.append(ticket["id"])
        self.assertEqual(len(service.tickets()), 2)
        self.assertIsNone(store.snapshot_one(ids[0]))
        self.assertFalse(os.path.exists(store.log_path(ids[0])))

    def test_a_running_ticket_cannot_be_removed(self):
        service, _, _ = tasks_service()
        ticket, _ = service.submit("pi-1", SCRATCH, "sleep 2")
        with self.assertRaises(TaskError):
            service.remove(ticket["id"])
        service.cancel(ticket["id"])


class RunnerTests(unittest.TestCase):
    def test_a_ticket_runs_and_keeps_its_output(self):
        service, _, _ = tasks_service()
        ticket, _ = service.submit("pi-1", SCRATCH, "printf 'hello'")
        done = service.wait(ticket["id"], 10)
        self.assertEqual(done["status"], "done")
        self.assertEqual(done["exit"], 0)
        result = service.output(ticket["id"])
        self.assertEqual(result["data"], b"hello")
        self.assertEqual(result["size"], 5)

    def test_capacity_is_decided_after_the_replay_guard(self):
        service, _, _ = tasks_service(max_running=1)
        first, _ = service.submit("pi-1", SCRATCH, "sleep 30")
        replay, reused = service.submit("pi-1", SCRATCH, "sleep 30")
        self.assertTrue(reused)
        self.assertEqual(replay["id"], first["id"])
        with self.assertRaises(TaskError) as caught:
            service.submit("pi-1", SCRATCH, "sleep 31")
        self.assertEqual(caught.exception.code, "too-busy")
        service.cancel(first["id"])

    def test_a_reset_race_ends_the_child_and_the_submission(self):
        service, store, _ = tasks_service()
        runner = service._runner
        spawned = []
        real_spawn = runner._spawn

        def spawn(snapshot, env):
            child = real_spawn(snapshot, env)
            spawned.append(child)
            return child

        def gone(ticket_id, pid, started):
            raise LookupError(ticket_id)

        runner._spawn = spawn
        store.mark_running = gone
        with self.assertRaises(TaskError) as caught:
            service.submit("pi-1", SCRATCH, "sleep 30")
        self.assertEqual(caught.exception.code, "spawn-failed")
        self.assertEqual(len(spawned), 1)
        self.assertIsNotNone(spawned[0].poll())
        self.assertEqual(store.running_ids(), [])

    def test_a_paged_offset_past_the_end_is_clamped(self):
        service, _, _ = tasks_service()
        ticket, _ = service.submit("pi-1", SCRATCH, "printf 'abc'")
        service.wait(ticket["id"], 10)
        paged = service.output(ticket["id"], 100)
        self.assertEqual(paged["offset"], 3)
        self.assertEqual(paged["next"], 3)
        self.assertEqual(paged["data"], b"")
        self.assertEqual(paged["size"], 3)

    def test_a_failure_is_kept_not_lost(self):
        service, _, _ = tasks_service()
        ticket, _ = service.submit("pi-1", SCRATCH, "exit 3")
        done = service.wait(ticket["id"], 10)
        self.assertEqual(done["status"], "failed")
        self.assertEqual(done["exit"], 3)

    def test_a_timeout_is_a_failure_that_says_timed_out(self):
        service, _, _ = tasks_service()
        ticket, _ = service.submit("pi-1", SCRATCH, "sleep 5", 0.3)
        done = service.wait(ticket["id"], 10)
        self.assertEqual(done["status"], "failed")
        self.assertIn("timed out", done["error"])

    def test_cancel_stops_the_child(self):
        service, _, _ = tasks_service()
        ticket, _ = service.submit("pi-1", SCRATCH, "sleep 5")
        cancelled = service.cancel(ticket["id"])
        self.assertEqual(cancelled["status"], "cancelled")

    def test_zero_timeout_polls_instead_of_waiting(self):
        service, _, _ = tasks_service()
        ticket, _ = service.submit("pi-1", SCRATCH, "sleep 2")
        started = time.time()
        record = service.wait(ticket["id"], 0)
        self.assertLess(time.time() - started, 1.0)
        self.assertEqual(record["status"], "running")
        service.cancel(ticket["id"])

    def test_output_offsets_page_raw_bytes(self):
        service, _, _ = tasks_service()
        ticket, _ = service.submit("pi-1", SCRATCH, "printf 'abcdef'")
        service.wait(ticket["id"], 10)
        first = service.output(ticket["id"], 0)
        second = service.output(ticket["id"], 3)
        self.assertEqual(first["data"], b"abcdef")
        self.assertEqual(second["data"], b"def")
        self.assertEqual(second["next"], 6)
        self.assertEqual(second["size"], 6)

    def test_a_multibyte_output_is_paged_without_decoding(self):
        service, _, _ = tasks_service()
        script = "import sys;sys.stdout.buffer.write(bytes([99,97,102,195,169]))"
        # A ticket command is a Bash command string on every platform, so
        # the interpreter and its argument are quoted for Bash: a Windows
        # path loses its backslashes to any other quoting.
        command = shlex.join([sys.executable, "-c", script])
        ticket, _ = service.submit("pi-1", SCRATCH, command)
        service.wait(ticket["id"], 10)
        whole = service.output(ticket["id"])
        self.assertEqual(whole["data"], b"caf\xc3\xa9")
        paged = service.output(ticket["id"], 3)
        self.assertEqual(paged["data"], b"\xc3\xa9")
        self.assertEqual(paged["size"], 5)

    def test_the_environment_is_applied_to_the_child(self):
        service, _, _ = tasks_service()
        ticket, _ = service.submit("pi-1", SCRATCH, "printf '%s' \"$PI_SMOKE\"",
                                0.0, {"PI_SMOKE": "transient"})
        service.wait(ticket["id"], 10)
        self.assertEqual(service.output(ticket["id"])["data"], b"transient")

    def test_a_missing_directory_is_a_spawn_failure(self):
        service, _, _ = tasks_service()
        with self.assertRaises(TaskError) as caught:
            service.submit("pi-1", os.path.join(SCRATCH, "absent"), "true")
        self.assertEqual(caught.exception.code, "spawn-failed")
        self.assertEqual(service.tickets(), [])


class CloseCallbackTests(unittest.TestCase):
    """A close callback belongs to the exit it was parked on: a transfer
    to the relay is not one, a reset or a dead reply still is."""

    class Layout:
        def __init__(self, path):
            self.path = path

        def endpoint_path(self):
            return self.path

    class Handshake:
        @staticmethod
        def authorize(hello):
            return {}

    class Router:
        def __init__(self, make):
            self.make = make

        def dispatch(self, request, connection=None):
            return self.make(connection)

    def setUp(self):
        self.root = tempfile.mkdtemp(dir=SCRATCH)
        self.config = ServiceConfig()
        self.codec = WireCodec()
        self.calls = []

    def serve(self, make):
        layout = self.Layout(os.path.join(self.root, "control.json"))
        endpoint = ControlEndpoint(layout, self.config, self.Handshake(),
                                   self.Router(make), self.codec, "inst",
                                   "token")
        endpoint.start()
        self.addCleanup(endpoint.stop)
        coordinates = EndpointFile(layout.endpoint_path()).read()
        client = socket.create_connection(
            (coordinates["host"], coordinates["port"]), 2)
        self.addCleanup(client.close)
        stream = JsonLineStream(client, 65536, 8192)
        stream.write(self.codec.encode(
            self.codec.hello_request(coordinates["token"])))
        json.loads(stream.read())
        return client, stream

    def answer(self, stream):
        stream.write(self.codec.encode({"cmd": "handover"}))
        return json.loads(stream.read())

    def wait_for(self, count):
        deadline = time.monotonic() + 5
        while len(self.calls) < count and time.monotonic() < deadline:
            time.sleep(0.01)

    def counted(self):
        return lambda: self.calls.append("closed")

    def test_a_transfer_to_the_relay_is_not_a_close(self):
        client, stream = self.serve(lambda connection: ControlAction(
            reply={"ok": True}, on_close=self.counted(),
            upgrade=lambda socket_, initial: socket_.close()))
        self.assertEqual(self.answer(stream), {"ok": True})
        time.sleep(0.3)
        self.assertEqual(self.calls, [])

    def test_an_end_of_file_runs_the_callback_once(self):
        client, stream = self.serve(lambda connection: ControlAction(
            reply={"ok": True}, on_close=self.counted()))
        self.answer(stream)
        client.close()
        self.wait_for(1)
        self.assertEqual(self.calls, ["closed"])
        time.sleep(0.2)
        self.assertEqual(self.calls, ["closed"])

    def test_a_reply_that_cannot_be_sent_still_runs_the_callback(self):
        import struct

        def slow(connection):
            # The request is read and dispatched; the reply finds the
            # peer gone, which is a close like any other.
            time.sleep(0.2)
            return ControlAction(reply={"ok": True},
                                 on_close=self.counted())

        client, stream = self.serve(slow)
        stream.write(self.codec.encode({"cmd": "handover"}))
        client.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER,
                          struct.pack("ii", 1, 0))
        client.close()
        self.wait_for(1)
        self.assertEqual(self.calls, ["closed"])


class EndpointTests(unittest.TestCase):
    def setUp(self):
        self.store = tempfile.mkdtemp(dir=SCRATCH)
        self.app = DaemonApplication.from_environment({
            "PI_DAEMON_STATE_DIR": roots()[0],
            "PI_DAEMON_RUNTIME_DIR": roots()[1],
            "PI_DAEMON_SESSION_STORE_ROOT": self.store,
        }).start()
        self.coordinates = EndpointFile(self.app.endpoint_path()).read()
        self.codec = WireCodec()
        self.connection = None

    def tearDown(self):
        if self.connection is not None:
            self.connection.close()
        self.app.stop()

    def talk(self, request):
        if self.connection is None:
            self.connection = socket.create_connection(
                (self.coordinates["host"], self.coordinates["port"]), 2)
            self.stream = JsonLineStream(self.connection, 65536, 8192)
            self.stream.write(self.codec.encode(
                self.codec.hello_request(self.coordinates["token"])))
            self.greeting = json.loads(self.stream.read())
        self.stream.write(self.codec.encode(request))
        return json.loads(self.stream.read())

    def test_the_descriptor_names_its_instance_and_is_restricted(self):
        self.assertEqual(self.coordinates["instance"], self.app._instance)
        self.assertEqual(self.coordinates["srv"], "pi-daemon")

    def test_the_descriptor_file_is_private_where_modes_are_kept(self):
        if os.name != "posix":
            self.skipTest("POSIX file modes are not enforced here")
        mode = os.stat(self.app.endpoint_path()).st_mode & 0o777
        self.assertEqual(mode, 0o600)

    def conversation(self):
        """One indexed conversation inside the store the app was told to
        read, so a transcript verb has something real to answer."""
        slug = os.path.join(self.store, "--home-wire--")
        os.makedirs(slug, exist_ok=True)
        path = os.path.join(slug, "wire.jsonl")
        with open(path, "w", encoding="utf-8") as handle:
            handle.write('{"type":"session","version":3,"id":"e2e-sess",'
                         '"timestamp":"2026-01-01T00:00:00.000Z"}\n')
            handle.write('{"type":"message","id":"m1","parentId":null,'
                         '"timestamp":"2026-01-01T00:00:01.000Z",'
                         '"message":{"role":"user","content":"hi"}}\n')
        return path

    def test_a_transcript_verb_answers_over_the_wire(self):
        path = self.conversation()
        opened = self.talk({"cmd": "transcript-open", "file": path})
        self.assertTrue(opened.get("ok"), opened)
        stat = self.talk({"cmd": "transcript-stat",
                          "transcriptId": opened["transcriptId"]})
        self.assertTrue(stat.get("ok"), stat)
        self.assertEqual(stat["sessionId"], "e2e-sess")
        missing = self.talk({"cmd": "transcript-stat",
                             "transcriptId": "t-nope"})
        self.assertEqual(missing["error"], "no-such-transcript")

    def test_a_held_handover_keeps_serving_until_its_client_leaves(self):
        directory = tempfile.mkdtemp(dir=SCRATCH)
        gone = os.path.join(directory, "gone.jsonl")
        reply = self.talk({"cmd": "handover", "dir": directory,
                           "file": gone, "hold": True})
        self.assertTrue(reply["ok"], reply)
        self.assertTrue(reply["verdict"].startswith("target:pi-"), reply)
        # Parked, not blocked: the same connection still answers.
        self.assertTrue(self.talk({"cmd": "list"})["ok"])
        self.connection.close()
        self.connection = None
        # The close is the signal to host; the conversation is gone, so
        # nothing is hosted and nothing is left behind.
        time.sleep(0.8)
        listed = self.talk({"cmd": "list"})
        self.assertEqual(listed["sessions"], [])

    def test_a_handover_without_a_directory_is_refused(self):
        reply = self.talk({"cmd": "handover", "dir": "/does/not/exist",
                           "file": "/tmp/gone.jsonl"})
        self.assertEqual(reply["error"], "no-dir")

    def test_a_ticket_round_trip_over_the_wire(self):
        submitted = self.talk({"cmd": "ticket-submit", "session": "pi-1",
                               "cwd": SCRATCH, "command": "printf 'wire'"})
        self.assertTrue(submitted["ok"])
        self.assertTrue(submitted["id"].startswith("t-"))
        ticket_id = submitted["id"]
        waited = self.talk({"cmd": "ticket-wait", "id": ticket_id,
                            "timeout": 10})
        self.assertEqual(waited["ticket"]["status"], "done")
        self.assertEqual(waited["ticket"]["exit"], 0)
        self.assertIsNotNone(waited["ticket"]["finished"])
        output = self.talk({"cmd": "ticket-output", "id": ticket_id})
        self.assertEqual(output["output"], "wire")
        self.assertEqual(output["exit"], 0)
        self.assertEqual(output["status"], "done")
        paged = self.talk({"cmd": "ticket-output", "id": ticket_id,
                           "offset": 2})
        self.assertEqual(base64.b64decode(paged["data"]), b"re")
        self.assertEqual(paged["offset"], 2)
        self.assertEqual(paged["next"], 4)
        self.assertEqual(paged["size"], 4)

    def test_the_environment_is_transient_over_the_wire(self):
        submitted = self.talk({"cmd": "ticket-submit", "session": "pi-1",
                               "cwd": SCRATCH, "env": {"PI_WIRE": "yes"},
                               "command": "printf '%s' \"$PI_WIRE\""})
        self.talk({"cmd": "ticket-wait", "id": submitted["id"], "timeout": 10})
        output = self.talk({"cmd": "ticket-output", "id": submitted["id"]})
        self.assertEqual(output["output"], "yes")
        listed = self.talk({"cmd": "ticket-list"})
        self.assertNotIn("env", listed["tickets"][0])

    def test_an_unknown_command_is_answered_not_fatal(self):
        reply = self.talk({"cmd": "ticket-nope"})
        self.assertFalse(reply["ok"])
        self.assertEqual(reply["error"], "bad-request")

    def test_the_greeting_announces_the_published_capabilities(self):
        self.talk({"cmd": "ticket-list"})
        self.assertTrue(self.greeting["ok"])
        self.assertEqual(self.greeting["srv"], "pi-daemon")
        self.assertEqual(self.greeting["proto"], 1)
        self.assertEqual(self.greeting["index"], 1)
        self.assertEqual(self.greeting["caps"], ["transcript.v1"])

    def test_a_malformed_hello_is_bad_handshake(self):
        connection = socket.create_connection(
            (self.coordinates["host"], self.coordinates["port"]), 2)
        stream = JsonLineStream(connection, 65536, 8192)
        try:
            stream.write(b"nope\n")
            reply = json.loads(stream.read())
            self.assertFalse(reply["ok"])
            self.assertEqual(reply["error"], "bad-handshake")
        finally:
            stream.close()

    def test_a_malformed_request_is_bad_request(self):
        self.talk({"cmd": "ticket-list"})
        self.assertEqual(self.talk({"cmd": "ticket-submit"})["error"],
                         "bad-request")
        self.assertEqual(self.talk({"cmd": "ticket-submit", "session": "pi-1",
                                    "cwd": "relative", "command": "true"})
                         ["error"], "bad-request")
        self.assertEqual(self.talk({"cmd": "ticket-submit", "session": "pi-1",
                                    "cwd": SCRATCH, "command": "true",
                                    "timeout": 0})["error"], "bad-request")
        self.assertEqual(self.talk({"cmd": "ticket-submit", "session": "pi-1",
                                    "cwd": SCRATCH, "command": "true",
                                    "env": {"A": 1}})["error"],
                         "bad-request")

    def test_an_unknown_ticket_is_no_ticket(self):
        self.talk({"cmd": "ticket-list"})
        self.assertEqual(self.talk({"cmd": "ticket-wait", "id": "t-nope"})
                         ["error"], "no-ticket")
        self.assertEqual(self.talk({"cmd": "ticket-output", "id": "t-nope"})
                         ["error"], "no-ticket")
        self.assertEqual(self.talk({"cmd": "ticket-cancel", "id": "t-nope"})
                         ["error"], "no-ticket")
        self.assertEqual(self.talk({"cmd": "ticket-remove", "id": "t-nope"})
                         ["error"], "no-ticket")

    def test_numeric_strings_are_accepted_like_the_published_server(self):
        self.talk({"cmd": "ticket-list"})
        submitted = self.talk({"cmd": "ticket-submit", "session": "pi-1",
                               "cwd": SCRATCH, "command": "printf 'abc'",
                               "timeout": "5"})
        self.assertTrue(submitted["ok"])
        self.talk({"cmd": "ticket-wait", "id": submitted["id"],
                   "timeout": "10"})
        paged = self.talk({"cmd": "ticket-output", "id": submitted["id"],
                           "offset": "1"})
        self.assertEqual(base64.b64decode(paged["data"]), b"bc")
        self.assertEqual(paged["offset"], 1)

    def test_an_empty_session_filter_is_listed_not_refused(self):
        self.talk({"cmd": "ticket-list"})
        self.talk({"cmd": "ticket-submit", "session": "pi-1",
                   "cwd": SCRATCH, "command": "printf 'x'"})
        self.assertTrue(self.talk({"cmd": "ticket-list", "session": ""})["ok"])

    def test_a_null_wait_timeout_is_bad_request(self):
        self.talk({"cmd": "ticket-list"})
        submitted = self.talk({"cmd": "ticket-submit", "session": "pi-1",
                               "cwd": SCRATCH, "command": "printf 'x'"})
        self.assertEqual(self.talk({"cmd": "ticket-wait",
                                    "id": submitted["id"],
                                    "timeout": None})["error"],
                         "bad-request")

    def test_removing_a_running_ticket_is_refused(self):
        self.talk({"cmd": "ticket-list"})
        submitted = self.talk({"cmd": "ticket-submit", "session": "pi-1",
                               "cwd": SCRATCH, "command": "sleep 30"})
        self.assertEqual(self.talk({"cmd": "ticket-remove",
                                    "id": submitted["id"]})["error"],
                         "running")
        self.assertTrue(self.talk({"cmd": "ticket-cancel",
                                   "id": submitted["id"]})["ok"])

    def test_an_identical_running_submission_is_reused(self):
        self.talk({"cmd": "ticket-list"})
        request = {"cmd": "ticket-submit", "session": "pi-1",
                   "cwd": SCRATCH, "command": "sleep 30"}
        first = self.talk(request)
        second = self.talk(request)
        self.assertEqual(first["id"], second["id"])
        self.assertTrue(second["reused"])
        self.talk({"cmd": "ticket-cancel", "id": first["id"]})

    def test_tickets_reset_reports_its_counts(self):
        self.talk({"cmd": "ticket-list"})
        self.talk({"cmd": "ticket-submit", "session": "pi-1",
                   "cwd": SCRATCH, "command": "printf 'x'"})
        reset = self.talk({"cmd": "tickets-reset"})
        self.assertEqual(reset["removed"], 1)
        self.assertIn("cancelled", reset)

    def test_a_wrong_token_is_refused(self):
        connection = socket.create_connection(
            (self.coordinates["host"], self.coordinates["port"]), 2)
        stream = JsonLineStream(connection, 65536, 8192)
        try:
            stream.write(self.codec.encode({"cmd": "hello", "token": "wrong"}))
            self.assertFalse(json.loads(stream.read())["ok"])
        finally:
            stream.close()

    def test_the_probe_finds_a_live_service(self):
        probe = EndpointProbe(WireCodec(), 2, 2, 65536, 8192)
        self.assertEqual(probe.probe(self.coordinates)["srv"], "pi-daemon")
        self.assertIsNone(probe.probe({"host": "127.0.0.1", "port": 1,
                                       "token": "x"}))

    def test_a_second_instance_is_refused(self):
        other = DaemonApplication.from_environment({
            "PI_DAEMON_STATE_DIR": roots()[0],
            "PI_DAEMON_RUNTIME_DIR": os.path.dirname(self.app.endpoint_path()),
        })
        with self.assertRaises(RuntimeError):
            other.start()


class CommsSpawnTests(unittest.TestCase):
    """The real composition: comms launching through the sessions domain."""

    def setUp(self):
        self.app = DaemonApplication.from_environment({
            "PI_DAEMON_STATE_DIR": roots()[0],
            "PI_DAEMON_RUNTIME_DIR": roots()[1],
        }).start()
        self.scratch = tempfile.mkdtemp(dir=SCRATCH)

    def tearDown(self):
        self.app.stop()
        shutil.rmtree(self.scratch, ignore_errors=True)

    def spawn(self, **changes):
        service = self.app._comms
        # The default child outlives the assertions: `sessions` lists live
        # runs, so a child that exits first is a race, not a result.
        spec = {"agentId": "kid", "name": None, "dir": self.scratch,
                "argv": [sys.executable, "-c",
                         "import time; time.sleep(30)"],
                "cols": None, "rows": None, "env": None, "envOnce": None}
        spec.update(changes)
        return service.spawn({"nodeId": service.node_id(),
                              "agentId": "parent"}, "r1", spec)

    def test_comms_composes_a_launcher_over_the_sessions_service(self):
        self.assertIsNotNone(self.app._sessions)
        self.assertTrue(self.app._comms.spawns_enabled())

    def test_a_spawn_launches_a_real_child_and_reserves_its_mailbox(self):
        result = self.spawn()
        self.assertEqual(result["status"], "spawned")
        self.assertEqual(result["agent"], {"nodeId": self.app._comms.node_id(),
                                           "agentId": "kid"})
        self.assertEqual(result["session"], {"name": "kid"})
        self.assertTrue(self.app._comms_store.exists("kid"))
        names = [view["name"] for view in self.app._sessions.sessions()]
        self.assertIn("kid", names)

    def test_a_launch_reaches_the_real_sessions_domain_with_its_env(self):
        report = os.path.join(self.scratch, "env.txt")
        script = ("import os, json, time\n"
                  "open(%r, 'w').write(json.dumps(dict(os.environ)))\n"
                  "time.sleep(30)\n" % report)
        result = self.spawn(argv=[sys.executable, "-c", script],
                            envOnce={"PI_TEST_ONCE": "once"})
        self.assertEqual(result["status"], "spawned")
        child = self.app._sessions.sessions()
        self.assertEqual([view["name"] for view in child], ["kid"])
        deadline = time.monotonic() + 10.0
        while not os.path.exists(report) and time.monotonic() < deadline:
            time.sleep(0.02)
        with open(report, encoding="utf-8") as opened:
            environment = json.load(opened)
        self.assertEqual(environment.get("PI_TEST_ONCE"), "once")
        self.assertEqual(environment.get("PI_COMMS_AGENT_ID"), "kid")
        self.assertEqual(environment.get("PI_COMMS_PARENT_AGENT_ID"),
                         "parent")
        self.assertEqual(environment.get("PI_COMMS_PORT"),
                         str(self.app._comms._endpoint["port"]))

    def test_a_retry_replays_the_launch_it_already_made(self):
        first = self.spawn()
        second = self.spawn()
        self.assertEqual(second["spawnId"], first["spawnId"])
        self.assertFalse(second["created"])


class EntryTests(unittest.TestCase):
    def test_a_held_root_exits_3_and_says_why(self):
        # The unit's RestartPreventExitStatus names this code: no restart
        # can clear a held lock, so the failure must not look retryable.
        state, runtime = roots()
        held = mock.Mock()
        held.run.side_effect = InstanceHeldError(
            "another instance owns this runtime root")
        entry = DaemonEntry(
            environ={"PI_DAEMON_STATE_DIR": state,
                     "PI_DAEMON_RUNTIME_DIR": runtime},
            application_factory=lambda **_kwargs: held)
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            code = entry.main([])
        self.assertEqual(code, DaemonEntry.EXIT_HELD)
        self.assertEqual(stderr.getvalue(),
                         "pi-daemon: another instance owns this runtime "
                         "root\n")


class StopTests(unittest.TestCase):
    def test_a_control_stop_names_who_asked(self):
        # A stop that no supervisor asked for is what splits a host, so the
        # journal line names the command that asked for it.
        state, runtime = roots()
        app = DaemonApplication.from_environment(
            {"PI_DAEMON_STATE_DIR": state,
             "PI_DAEMON_RUNTIME_DIR": runtime}).start()
        coordinates = EndpointFile(app.endpoint_path()).read()
        codec = WireCodec()
        stderr = io.StringIO()
        connection = socket.create_connection(
            (coordinates["host"], coordinates["port"]), 2)
        try:
            with contextlib.redirect_stderr(stderr):
                stream = JsonLineStream(connection, 65536, 8192)
                stream.write(codec.encode(
                    codec.hello_request(coordinates["token"])))
                stream.read()
                stream.write(codec.encode({"cmd": "shutdown", "by": 4242}))
                self.assertEqual(json.loads(stream.read()), {"ok": True})
                app._stopping.wait(5)
        finally:
            connection.close()
            app.stop()
        self.assertIn("cause=control shutdown by pid 4242",
                      stderr.getvalue())

    def test_a_signal_stop_names_the_signal(self):
        state, runtime = roots()
        app = DaemonApplication.from_environment(
            {"PI_DAEMON_STATE_DIR": state,
             "PI_DAEMON_RUNTIME_DIR": runtime}).start()
        stderr = io.StringIO()
        try:
            with contextlib.redirect_stderr(stderr):
                app._on_signal(signal.SIGTERM, None)
        finally:
            app.stop()
        self.assertIn("cause=signal SIGTERM", stderr.getvalue())

    def test_stop_removes_the_descriptor_and_releases_ownership(self):
        state, runtime = roots()
        environment = {"PI_DAEMON_STATE_DIR": state,
                       "PI_DAEMON_RUNTIME_DIR": runtime}
        first = DaemonApplication.from_environment(environment).start()
        path = first.endpoint_path()
        file_path = EndpointFile(path)
        self.assertIsNotNone(file_path.read())
        first.stop()
        self.assertIsNone(file_path.read())
        second = DaemonApplication.from_environment(environment).start()
        second.stop()

    def test_a_foreign_descriptor_is_not_removed(self):
        state, runtime = roots()
        file_path = EndpointFile(os.path.join(runtime, "control.json"))
        os.makedirs(runtime, exist_ok=True)
        file_path.publish({"instance": "other", "host": "h", "port": 1})
        self.assertFalse(file_path.remove_owned("mine"))
        self.assertIsNotNone(file_path.read())


if __name__ == "__main__":
    unittest.main(verbosity=2)
