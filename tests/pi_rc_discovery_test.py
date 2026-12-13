#!/usr/bin/env python3
"""pi-rc endpoint discovery: explicit, descriptor-first, legacy fallback.

The descriptor cases use a real loopback listener's endpoint file, so a
resolved path is one a client could dial; discovery itself never
connects.
"""

import contextlib
import io
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import unittest
from importlib.machinery import SourceFileLoader
from unittest import mock

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(REPO, "pi", "lib"))

import isolation

# Every root this module probes belongs to its own scratch tree, never
# the host's live daemon.
ISOLATION = isolation.ScratchEnvironment()
ISOLATION.apply()

import pi_platform
import pi_services

SCRATCH = tempfile.mkdtemp(prefix="pi-rc-discovery-",
                           dir=isolation.host_scratch())


def tearDownModule():
    ISOLATION.cleanup()
    shutil.rmtree(SCRATCH, ignore_errors=True)


pi_rc = SourceFileLoader(
    "pi_rc_discovery", os.path.join(REPO, "pi", "bin", "pi-rc")).load_module()


class LoopbackEndpoint:
    """A listening loopback socket plus the endpoint file naming it."""

    def __init__(self, path):
        self.socket = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.socket.bind(("127.0.0.1", 0))
        self.socket.listen(1)
        self.path = path
        host, port = self.socket.getsockname()
        pi_platform.EndpointFile(path).write(host, port, "token")

    def close(self):
        self.socket.close()


class Fixture(unittest.TestCase):
    def setUp(self):
        self.base = tempfile.mkdtemp(dir=SCRATCH)
        self.root = os.path.join(self.base, "services")
        self.listener = LoopbackEndpoint(
            os.path.join(self.base, "endpoint.json"))
        self.environ = {"PI_SERVICES_DIR": self.root}
        self.services = pi_services.ServiceDirectory(root=self.root)

    def tearDown(self):
        self.listener.close()

    def publish(self, provider, version=1, endpoint=None, pid=None,
                protocol="pi-pty-host/1"):
        descriptor = {
            "service": "session-host", "version": version,
            "protocol": protocol, "provider": provider,
            "pid": os.getpid() if pid is None else pid,
            "endpoint_file": endpoint or self.listener.path,
            "activation": {"kind": "exec", "argv": ["pi-rc", "daemon-start"]},
        }
        directory = os.path.join(self.root, "session-host")
        os.makedirs(directory, exist_ok=True)
        path = os.path.join(directory, provider + ".json")
        with open(path, "w", encoding="utf-8") as handle:
            json.dump(descriptor, handle)
        return path

    def resolver(self, environ=None):
        return pi_rc.EndpointResolver(
            environ=self.environ if environ is None else environ,
            services=self.services)


class ResolutionTests(Fixture):
    def test_discovery_takes_the_highest_live_version(self):
        older = LoopbackEndpoint(os.path.join(self.base, "older.json"))
        newer = LoopbackEndpoint(os.path.join(self.base, "newer.json"))
        try:
            self.publish("older", version=1, endpoint=older.path)
            self.publish("newer", version=3, endpoint=newer.path)
            self.assertEqual(self.resolver().resolve(), newer.path)
        finally:
            older.close()
            newer.close()

    def test_stale_descriptors_are_skipped(self):
        dead = subprocess.Popen([sys.executable, "-c", "pass"])
        dead.wait()
        missing = os.path.join(self.base, "absent.json")
        no_coordinates = os.path.join(self.base, "empty-endpoint.json")
        with open(no_coordinates, "w", encoding="utf-8") as handle:
            handle.write("{}")
        dead_endpoint = os.path.join(self.base, "dead-endpoint.json")
        pi_platform.EndpointFile(dead_endpoint).write(
            "127.0.0.1", 1, "token")
        protocol_endpoint = os.path.join(self.base, "protocol-endpoint.json")
        pi_platform.EndpointFile(protocol_endpoint).write(
            "127.0.0.1", 1, "token")
        self.publish("dead", version=9, endpoint=dead_endpoint, pid=dead.pid)
        self.publish("missing", version=8, endpoint=missing)
        self.publish("no-coordinates", version=7, endpoint=no_coordinates)
        malformed = self.publish("malformed", version=6)
        with open(malformed, "w", encoding="utf-8") as handle:
            handle.write("{not json")
        self.publish("other-protocol", version=5,
                     endpoint=protocol_endpoint, protocol="pi-rpc/1")
        self.publish("live", version=4)
        self.assertEqual(self.resolver().resolve(), self.listener.path)
        # Skipping is a read: only the provider's own sweep removes them.
        for provider in ("dead", "missing", "no-coordinates", "malformed",
                         "other-protocol"):
            self.assertTrue(os.path.exists(os.path.join(
                self.root, "session-host", provider + ".json")))

    def test_empty_root_falls_back_to_the_legacy_path(self):
        runtime = os.path.join(self.base, "runtime")
        environ = {"XDG_RUNTIME_DIR": runtime}
        expected = os.path.join(runtime, "pi-pty-host.sock")
        with mock.patch.dict(os.environ, environ, clear=False):
            resolved = pi_rc.EndpointResolver(
                environ=environ, services=self.services).resolve()
        self.assertEqual(resolved, expected)

    def test_explicit_path_wins_over_environment_and_discovery(self):
        self.publish("live")
        environ = dict(self.environ, PI_DAEMON_ENDPOINT="/env/endpoint.json")
        resolver = self.resolver(environ)
        self.assertEqual(resolver.resolve("/explicit/endpoint.json"),
                         "/explicit/endpoint.json")
        self.assertEqual(resolver.resolve(), "/env/endpoint.json")

    def test_client_resolves_at_use(self):
        client = pi_rc.DaemonClient(resolver=self.resolver())
        self.assertIsNone(client._sock_path, "nothing probed at construction")
        self.publish("late")
        self.assertEqual(client.sock_path, self.listener.path)

    def test_client_honours_an_explicit_path(self):
        client = pi_rc.DaemonClient(
            sock_path="/explicit/endpoint.json", resolver=self.resolver())
        self.assertEqual(client.sock_path, "/explicit/endpoint.json")


class EndpointOptionTests(unittest.TestCase):
    def test_leading_options(self):
        self.assertEqual(
            pi_rc.endpoint_option(["--endpoint", "/x", "ls"]),
            ("/x", ["ls"]))
        self.assertEqual(
            pi_rc.endpoint_option(["--endpoint=/x", "ls"]),
            ("/x", ["ls"]))
        self.assertEqual(
            pi_rc.endpoint_option(["--endpoint=a", "--endpoint", "b", "ls"]),
            ("b", ["ls"]))

    def test_command_arguments_are_never_scanned(self):
        self.assertEqual(
            pi_rc.endpoint_option(["ls", "--endpoint", "/x"]),
            (None, ["ls", "--endpoint", "/x"]))
        self.assertEqual(
            pi_rc.endpoint_option(
                ["ticket-submit", "--", "tool", "--endpoint", "child"]),
            (None, ["ticket-submit", "--", "tool", "--endpoint", "child"]))

    def test_no_arguments(self):
        self.assertEqual(pi_rc.endpoint_option([]), (None, []))

    def test_missing_value_is_a_usage_error(self):
        with self.assertRaises(SystemExit) as raised:
            pi_rc.endpoint_option(["--endpoint"])
        self.assertEqual(raised.exception.code, pi_rc.EXIT_USAGE)


class SessionNameTests(unittest.TestCase):
    def test_a_prefixed_name_is_not_prefixed_again(self):
        self.assertEqual(pi_rc.session_name("pi-ederevx-9580"),
                         "pi-ederevx-9580")
        self.assertEqual(pi_rc.session_name("ederevx-9580"),
                         "pi-ederevx-9580")
        self.assertEqual(pi_rc.session_name("sfworkload-owner"),
                         "pi-sfworkload-owner")

    def test_a_revive_reopens_the_record_the_daemon_resolved(self):
        base = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, base, True)
        stored = os.path.join(base, "legacy.jsonl")
        open(stored, "w").close()
        replies = iter([
            {"ok": False, "error": "no-session", "file": stored},
            {"ok": True, "name": "sfworkload-owner"},
            {"ok": True, "created": True},
            {"ok": True, "name": "sfworkload-owner", "state": "idle"},
        ])
        sent = []
        flow = pi_rc.AttachFlow(None, pi_rc.session_name("sfworkload-owner"),
                                80, 24, dir_="/tmp")
        with mock.patch.object(pi_rc, "send_json",
                               lambda sock, obj: sent.append(obj)), \
                mock.patch.object(pi_rc, "read_json_line",
                                  lambda sock: (next(replies), b"")), \
                mock.patch.object(pi_rc.PROCESS, "pi_argv",
                                  lambda args=(): ["pi"] + list(args)), \
                contextlib.redirect_stdout(io.StringIO()):
            flow.handshake(None)
        start = [request for request in sent
                 if request["cmd"] == "start"][0]
        self.assertEqual(start["name"], "sfworkload-owner")
        self.assertEqual(start["argv"], ["pi", "--session", stored])

    def test_a_revive_stores_the_typed_name_under_the_daemon_spelling(self):
        base = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, base, True)
        stored = os.path.join(base, "legacy.jsonl")
        open(stored, "w").close()
        replies = iter([
            {"ok": False, "error": "no-session", "file": stored,
             "recorded": "pi-a", "dir": base},
            {"ok": True, "created": True},
            {"ok": True, "name": "pi-a", "state": "idle"},
        ])
        sent = []
        flow = pi_rc.AttachFlow(None, "pi-a", 80, 24, dir_="/tmp")
        with mock.patch.object(pi_rc, "send_json",
                               lambda sock, obj: sent.append(obj)), \
                mock.patch.object(pi_rc, "read_json_line",
                                  lambda sock: (next(replies), b"")), \
                mock.patch.object(pi_rc.PROCESS, "pi_argv",
                                  lambda args=(): ["pi"] + list(args)), \
                contextlib.redirect_stdout(io.StringIO()):
            flow.handshake(None)
        start = [request for request in sent
                 if request["cmd"] == "start"][0]
        # The record's own spelling and directory win over what was typed.
        self.assertEqual(start["name"], "pi-a")
        self.assertEqual(start["dir"], base)

    def test_a_revive_without_a_conversation_refuses_to_start_fresh(self):
        replies = iter([{"ok": False, "error": "no-session",
                         "recorded": "pi-a"}])
        sent = []
        flow = pi_rc.AttachFlow(None, "pi-a", 80, 24, dir_="/tmp")
        errors = io.StringIO()
        with mock.patch.object(pi_rc, "send_json",
                               lambda sock, obj: sent.append(obj)), \
                mock.patch.object(pi_rc, "read_json_line",
                                  lambda sock: (next(replies), b"")), \
                contextlib.redirect_stderr(errors), \
                self.assertRaises(SystemExit) as caught:
            flow.handshake(None)
        self.assertEqual(caught.exception.code, 1)
        self.assertEqual([request for request in sent
                          if request["cmd"] == "start"], [],
                         "nothing is started")
        self.assertIn("never recorded a conversation", errors.getvalue())

    def test_a_revive_whose_conversation_is_gone_refuses_to_start_fresh(self):
        missing = os.path.join(tempfile.gettempdir(), "no-such-conv.jsonl")
        replies = iter([{"ok": False, "error": "no-session",
                         "file": missing, "recorded": "pi-a"}])
        sent = []
        flow = pi_rc.AttachFlow(None, "pi-a", 80, 24, dir_="/tmp")
        errors = io.StringIO()
        with mock.patch.object(pi_rc, "send_json",
                               lambda sock, obj: sent.append(obj)), \
                mock.patch.object(pi_rc, "read_json_line",
                                  lambda sock: (next(replies), b"")), \
                contextlib.redirect_stderr(errors), \
                self.assertRaises(SystemExit) as caught:
            flow.handshake(None)
        self.assertEqual(caught.exception.code, 1)
        self.assertEqual([request for request in sent
                          if request["cmd"] == "start"], [],
                         "nothing is started")
        self.assertIn("nothing to resume", errors.getvalue())

    def test_a_revive_whose_name_is_still_held_claims_no_recreate(self):
        base = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, base, True)
        stored = os.path.join(base, "legacy.jsonl")
        open(stored, "w").close()
        replies = iter([
            {"ok": False, "error": "no-session", "file": stored,
             "recorded": "pi-a", "dir": base},
            {"ok": True, "created": False},
        ])
        sent = []
        flow = pi_rc.AttachFlow(None, "pi-a", 80, 24, dir_="/tmp")
        out, errors = io.StringIO(), io.StringIO()
        with mock.patch.object(pi_rc, "send_json",
                               lambda sock, obj: sent.append(obj)), \
                mock.patch.object(pi_rc, "read_json_line",
                                  lambda sock: (next(replies), b"")), \
                mock.patch.object(pi_rc.PROCESS, "pi_argv",
                                  lambda args=(): ["pi"] + list(args)), \
                contextlib.redirect_stdout(out), \
                contextlib.redirect_stderr(errors), \
                self.assertRaises(SystemExit) as caught:
            flow.handshake(None)
        self.assertEqual(caught.exception.code, 1)
        self.assertNotIn("recreated", out.getvalue())
        self.assertEqual([request for request in sent
                          if request["cmd"] == "attach"],
                         [sent[0]], "nothing is attached twice")
        self.assertIn("nothing was started", errors.getvalue())

    def test_a_revive_in_a_gone_directory_says_where_it_lands(self):
        base = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, base, True)
        stored = os.path.join(base, "legacy.jsonl")
        open(stored, "w").close()
        gone = os.path.join(base, "gone-dir")
        replies = iter([
            {"ok": False, "error": "no-session", "file": stored,
             "recorded": "pi-a", "dir": gone},
            {"ok": True, "created": True},
            {"ok": True, "name": "pi-a", "state": "idle"},
        ])
        sent = []
        flow = pi_rc.AttachFlow(None, "pi-a", 80, 24, dir_=base)
        errors = io.StringIO()
        with mock.patch.object(pi_rc, "send_json",
                               lambda sock, obj: sent.append(obj)), \
                mock.patch.object(pi_rc, "read_json_line",
                                  lambda sock: (next(replies), b"")), \
                mock.patch.object(pi_rc.PROCESS, "pi_argv",
                                  lambda args=(): ["pi"] + list(args)), \
                contextlib.redirect_stdout(io.StringIO()), \
                contextlib.redirect_stderr(errors):
            flow.handshake(None)
        start = [request for request in sent
                 if request["cmd"] == "start"][0]
        self.assertEqual(start["dir"], base, "it lands where it was run")
        self.assertIn("which is gone", errors.getvalue())

    def test_stopping_a_session_that_is_not_running_says_so(self):
        client = mock.Mock()
        client.control.return_value = {"ok": True, "name": "pi-x",
                                       "queued": False, "alive": False,
                                       "state": "idle"}
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            pi_rc.cmd_stop(["pi-x"], client)
        self.assertIn("'pi-x' was not running", out.getvalue())
        self.assertNotIn("stopped", out.getvalue())
        client.control.assert_called_once_with({"cmd": "stop",
                                                "name": "pi-x"})


class ListingTests(unittest.TestCase):
    def listing(self, reply, args=()):
        client = mock.Mock()
        client.control.return_value = reply
        out, errors = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), \
                contextlib.redirect_stderr(errors):
            pi_rc.cmd_ls(list(args), client)
        return out.getvalue(), errors.getvalue(), client

    def test_the_default_listing_prints_live_rows_and_mentions_the_rest(self):
        out, errors, client = self.listing({
            "ok": True, "stopped": 2,
            "sessions": [{"name": "pi-workload", "dir": "/s", "pid": 7,
                          "phase": "running", "state": "idle",
                          "attached": True, "clients": 1,
                          "file": "/s/conv.jsonl"}]})
        client.control.assert_called_once_with({"cmd": "list",
                                                "all": False})
        # The listing prints the short name a caller can type back.
        self.assertIn("workload\t/s\tpid 7\tattached\tidle\t/s/conv.jsonl",
                      out)
        self.assertIn("2 stopped session(s) not shown", errors)

    def test_all_asks_the_daemon_for_the_stopped_records(self):
        out, errors, client = self.listing(normal_all_reply(), ["--all"])
        client.control.assert_called_once_with({"cmd": "list", "all": True})
        self.assertIn("stopped:resumable", out)
        self.assertIn("stopped:no-conversation", out)
        self.assertIn("stopped:file-missing", out)
        self.assertIn("stopped:resumable:unfinished", out)
        self.assertEqual(errors, "", "nothing is left out to mention")

    def test_a_clean_reap_is_not_reported_unfinished(self):
        out, errors, _client = self.listing({"ok": True, "sessions": [
            {"name": "pi-reaped", "dir": "/s", "pid": None,
             "phase": "exited", "desired": "running", "attached": False,
             "clients": 0, "state": "idle", "file": "/s/conv.jsonl",
             "fileExists": True,
             "ended": {"verdict": "settled", "cause": "reap"}},
            {"name": "pi-crashed", "dir": "/s", "pid": None,
             "phase": "exited", "desired": "running", "attached": False,
             "clients": 0, "state": "busy", "file": "/s/crashed.jsonl",
             "fileExists": True,
             "ended": {"verdict": "died_mid_run", "cause": "signal"}},
        ]}, ["--all"])
        self.assertIn("reaped\t/s\t-\t-\tstopped:resumable\t", out)
        self.assertIn("crashed\t/s\t-\t-\tstopped:resumable:unfinished",
                      out)
        self.assertEqual(errors, "")

    def test_a_double_prefixed_record_is_printed_under_its_own_name(self):
        # pi-pi-x is the twin a pre-fix client created; printed as "pi-x"
        # its neighbour's live session would be attached instead, so the
        # listing may only shorten a name that resolves to the same record.
        out, errors, client = self.listing({"ok": True, "sessions": [
            {"name": "pi-pi-x", "dir": "/s", "pid": None,
             "phase": "exited", "desired": "stopped", "attached": False,
             "clients": 0, "state": None, "file": "/s/conv.jsonl",
             "fileExists": True},
            {"name": "pi-x", "dir": "/s", "pid": 9,
             "phase": "running", "desired": "running", "state": "idle",
             "attached": False, "clients": 0, "file": "/s/x.jsonl"},
        ]}, ["--all"])
        self.assertIn("pi-pi-x\t/s\t-\t-\tstopped:resumable", out)
        self.assertIn("x\t/s\tpid 9", out)
        self.assertEqual(errors, "")

    def test_a_listing_rejects_a_flag_it_does_not_know(self):
        with self.assertRaises(SystemExit):
            self.listing({"ok": True, "sessions": []}, ["--nope"])


class WrapperNameTests(unittest.TestCase):
    # owned and which feed the pi wrapper's guard and its attach fallback, so
    # what they print must name the record itself and not its neighbour.
    def output(self, command, reply):
        client = mock.Mock()
        client.control.return_value = reply
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            command(client)
        return out.getvalue()

    def test_owned_names_a_double_prefixed_record_in_full(self):
        conversation = os.path.join(SCRATCH, "owned.jsonl")
        open(conversation, "w").close()
        cwd = os.getcwd()
        os.chdir(SCRATCH)
        try:
            out = self.output(
                lambda client: pi_rc.cmd_owned([], client),
                {"ok": True, "sessions": [
                    {"name": "pi-pi-x", "dir": SCRATCH, "state": "idle",
                     "phase": "running", "file": conversation}]})
        finally:
            os.chdir(cwd)
        self.assertEqual(out, "pi-pi-x\n")

    def test_which_names_a_double_prefixed_record_in_full(self):
        out = self.output(
            lambda client: pi_rc.cmd_which(["/s/conv.jsonl"], client),
            {"ok": True, "name": "pi-pi-x"})
        self.assertEqual(out, "pi-pi-x\n")


def normal_all_reply():
    # One of each state a stopped record can be in, in the daemon's own
    # words: a conversation to resume, none ever recorded, or one the
    # directory no longer holds.
    stopped = {"pid": None, "attached": False, "clients": 0,
               "phase": "exited", "state": None}
    return {"ok": True, "sessions": [
        dict(stopped, name="pi-a", desired="stopped", dir="/s",
             file="/s/conv.jsonl", fileExists=True),
        dict(stopped, name="pi-b", desired="stopped", dir="/s",
             file=None, fileExists=False),
        dict(stopped, name="pi-c", desired="stopped", dir="/s",
             file="/s/gone.jsonl", fileExists=False),
        dict(stopped, name="pi-d", desired="running", dir="/s",
             file="/s/conv.jsonl", fileExists=True),
    ]}




class StateCommandTests(unittest.TestCase):
    """`pi-rc state` and the activity argument a publisher samples with."""

    SEQUENCE = ("--seq", "5", "--turn", "1", "--pid", str(os.getpid()))

    def publish(self, extra, answer=None):
        client = mock.Mock()
        client.control.return_value = answer if answer is not None else {
            "ok": True, "accepted": True, "activityVersion": 1}
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            pi_rc.cmd_state(["pi-a", "busy", *self.SEQUENCE, *extra], client)
        return client.control.call_args[0][0], stdout.getvalue()

    def test_state_forwards_activity_as_an_object(self):
        request, _out = self.publish(
            ["--activity", '{"id": 7, "tool": "bash", "detail": "make ü"}'])
        self.assertEqual(request["activity"],
                         {"id": 7, "tool": "bash", "detail": "make ü"})

    def test_state_forwards_an_explicit_clear(self):
        request, _out = self.publish(["--activity", "null"])
        self.assertIn("activity", request)
        self.assertIsNone(request["activity"])

    def test_state_without_activity_keeps_the_legacy_request(self):
        request, out = self.publish([])
        self.assertNotIn("activity", request)
        self.assertNotIn("activityBase", request)
        self.assertIn("activityVersion", out,
                      "a stamped publish carries the receipt")

    def test_an_unstamped_publish_prints_no_receipt(self):
        client = mock.Mock()
        client.control.return_value = {"ok": True, "accepted": True,
                                       "activityVersion": 1}
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            pi_rc.cmd_state(["pi-a", "busy"], client)
        self.assertEqual(stdout.getvalue(), "",
                         "an interactive call stays silent")

    def test_state_forwards_the_fence_of_a_sample(self):
        request, _out = self.publish(
            ["--activity", '{"id": 1, "tool": "read"}',
             "--activity-base", "4"])
        self.assertEqual(request["activityBase"], 4)

    def test_state_rejects_malformed_activity_before_control(self):
        client = mock.Mock()
        with contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit):
                pi_rc.cmd_state(["pi-a", "busy", *self.SEQUENCE,
                                 "--activity", "{oops"], client)
        self.assertFalse(client.control.called, "nothing reached the daemon")

    def test_state_reports_support_only_when_advertised(self):
        _request, out = self.publish(
            ["--activity", "null"],
            answer={"ok": True, "accepted": True})
        self.assertEqual(out, "",
                         "a daemon without the contract says nothing")

    def test_an_old_daemon_keeps_the_state_command_usable(self):
        request, out = self.publish([], answer={"ok": True,
                                                "accepted": True})
        self.assertEqual(request["state"], "busy")
        self.assertEqual(out, "")

if __name__ == "__main__":
    unittest.main(verbosity=2)
