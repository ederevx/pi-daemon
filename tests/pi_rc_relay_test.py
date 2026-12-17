#!/usr/bin/env python3
"""The attach relay's seams: the bounded control round-trip and the
backpressure-preserving output pump.

These are platform-neutral: the socket fronts are plain socketpairs, so
the relay logic runs the same way Windows and POSIX run it.
"""

import os
import select
import socket
import sys
import threading
import time
import unittest
from importlib.machinery import SourceFileLoader
from unittest import mock

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(REPO, "pi", "lib"))

pi_rc = SourceFileLoader(
    "pi_rc_relay", os.path.join(REPO, "pi", "bin", "pi-rc")).load_module()


class DaemonClientControlTest(unittest.TestCase):
    """A single control round-trip cannot wait forever for a reply."""

    def setUp(self):
        self.client = pi_rc.DaemonClient()
        self.relay, peer = socket.socketpair()
        self.client.connect = mock.Mock(return_value=self.relay)
        self.peer = peer

    def tearDown(self):
        for sock in (self.relay, self.peer):
            try:
                sock.close()
            except OSError:
                pass

    def test_a_reply_within_the_timeout_is_returned(self):
        def reply():
            time.sleep(0.02)
            self.peer.sendall(b'{"ok": true}\n')

        threading.Thread(target=reply).start()
        resp = self.client.control({"cmd": "state"})
        self.assertEqual(resp, {"ok": True})
        # The response recv rides the deadline's remaining budget.
        self.assertGreater(self.relay.gettimeout(), 0)
        self.assertLessEqual(self.relay.gettimeout(), pi_rc.CONTROL_TIMEOUT)

    def test_a_silent_daemon_ends_the_round_trip_bounded(self):
        with self.assertRaises(SystemExit) as raised:
            self.client.control({"cmd": "state"}, timeout=0.2)
        self.assertEqual(raised.exception.code, pi_rc.EXIT_AMBIGUOUS)
        # The caller passed the wait's own timeout, not the default.
        self.assertEqual(self.client.connect.call_args.args[0], 0.2)

    def test_a_trickling_reply_cannot_run_past_the_deadline(self):
        # One drip per interval keeps every per-op timeout quiet, so only
        # the round-trip's deadline can end this connection.
        def trickle():
            while True:
                self.peer.sendall(b" ")
                time.sleep(0.1)

        threading.Thread(target=trickle, daemon=True).start()
        start = time.monotonic()
        with self.assertRaises(SystemExit) as raised:
            self.client.control({"cmd": "state"}, timeout=0.4)
        self.assertEqual(raised.exception.code, pi_rc.EXIT_AMBIGUOUS)
        self.assertLess(time.monotonic() - start, pi_rc.CONTROL_TIMEOUT)

    def test_a_trickling_line_refuses_to_read_past_its_deadline(self):
        self.peer.sendall(b"{")
        with self.assertRaises(TimeoutError):
            pi_rc.read_json_line(self.relay, deadline=time.monotonic() + 0.2)

    def test_a_request_the_daemon_stops_reading_cannot_outwait_it(self):
        # connect returned a connection whose peer never reads again;
        # the request sendall must still die at the deadline, not
        # strand the wait in blocking mode.
        big = {"cmd": "state", "payload": "x" * (2 << 20)}
        start = time.monotonic()
        with self.assertRaises(SystemExit) as raised:
            self.client.control(big, timeout=0.5)
        self.assertEqual(raised.exception.code, pi_rc.EXIT_AMBIGUOUS)
        self.assertLess(time.monotonic() - start, 5.0)


class BridgePumpSocketTest(unittest.TestCase):
    """A full to_tty queue applies backpressure instead of dropping."""

    def setUp(self):
        self.relay, peer = socket.socketpair()
        self.peer = peer
        self.bridge = pi_rc.Bridge(object(), self.relay, "name",
                                    terminal=mock.Mock())

    def tearDown(self):
        self.bridge.resizer.close()
        for sock in (self.relay, self.peer):
            try:
                sock.close()
            except OSError:
                pass

    def _ready(self):
        return select.select([self.relay], [], [], 1.0)[0]

    def test_the_queue_bounded_recv_keeps_every_arriving_byte(self):
        to_tty = bytearray(b"x" * (pi_rc.MAX_BUF - 10))
        self.peer.sendall(b"y" * 200)
        ready = self._ready()
        while self.bridge._pump_socket(ready, to_tty):
            if len(to_tty) >= pi_rc.MAX_BUF:
                break
            ready = self._ready()
        self.assertEqual(bytes(to_tty),
                         b"x" * (pi_rc.MAX_BUF - 10) + b"y" * 10)
        # Everything past the bound stays queued on the connection, not
        # dropped at the seam.
        self.assertEqual(self.relay.recv(200), b"y" * 190)

    def test_a_full_queue_receives_nothing_more(self):
        to_tty = bytearray(b"x" * pi_rc.MAX_BUF)
        self.peer.sendall(b"y" * 200)
        ready = self._ready()
        self.assertTrue(self.bridge._pump_socket(ready, to_tty))
        self.assertEqual(bytes(to_tty), b"x" * pi_rc.MAX_BUF)


    def test_a_bridge_hands_its_viewer_to_the_resizer(self):
        bridge = pi_rc.Bridge(object(), self.relay, "name",
                              terminal=mock.Mock(), viewer="v1")
        self.addCleanup(bridge.resizer.close)
        self.assertEqual(bridge.resizer.viewer, "v1")


class BridgeResizeTest(unittest.TestCase):
    """Resizes coalesce onto one bounded control worker."""

    def setUp(self):
        self.controls = []
        self.client = mock.Mock()

        def control(req, timeout=None):
            self.controls.append((req, timeout))
            time.sleep(0.02)
            return {"ok": True}

        self.client.control.side_effect = control
        self.resizer = pi_rc.BridgeResize(self.client, "name")

    def tearDown(self):
        self.resizer.close()

    def test_a_named_terminal_sends_its_viewer_id(self):
        named = pi_rc.BridgeResize(self.client, "name", viewer="v1")
        self.addCleanup(named.close)
        named.submit(100, 40)
        deadline = time.monotonic() + 2.0
        while not self.controls and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertEqual(self.controls[0][0],
                         {"cmd": "resize", "name": "name",
                          "cols": 100, "rows": 40, "viewer": "v1"})

    def test_a_submit_is_delivered_with_the_default_timeout(self):
        self.resizer.submit(100, 40)
        deadline = time.monotonic() + 2.0
        while not self.controls and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertEqual(self.controls[0][0],
                         {"cmd": "resize", "name": "name",
                          "cols": 100, "rows": 40})
        self.assertEqual(self.controls[0][1], pi_rc.CONTROL_TIMEOUT)

    def test_quick_submits_coalesce_to_the_newest_size(self):
        self.resizer.submit(100, 40)
        self.resizer.submit(101, 41)
        deadline = time.monotonic() + 2.0
        while len(self.controls) < 1 and time.monotonic() < deadline:
            time.sleep(0.01)
        deadline = time.monotonic() + 2.0
        while len(self.controls) < 2 and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertEqual(self.controls[-1][0]["cols"], 101)

    def test_close_stops_the_worker(self):
        self.resizer.close()
        self.assertFalse(self.resizer._thread.is_alive())

    def test_a_submit_after_close_is_refused(self):
        self.resizer.close()
        self.assertFalse(self.resizer.submit(100, 40))

    def test_the_worker_survives_a_failed_resize_and_serves_the_next(self):
        # The recording stub raises for the first round trip and serves
        # the next, like a daemon that refuses one resize then recovers.
        attempts = {"n": 0}

        def control(req, timeout=None):
            self.controls.append((req, timeout))
            attempts["n"] += 1
            if attempts["n"] == 1:
                raise OSError("refused")
            return {"ok": True}

        self.client.control.side_effect = control
        self.resizer.submit(100, 40)
        deadline = time.monotonic() + 2.0
        while len(self.controls) < 1 and time.monotonic() < deadline:
            time.sleep(0.01)
        self.resizer.submit(101, 41)
        deadline = time.monotonic() + 2.0
        while len(self.controls) < 2 and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertEqual(self.controls[1][0]["cols"], 101)

    def test_close_joins_an_in_flight_round_trip(self):
        entered = threading.Event()
        release = threading.Event()

        def control(req, timeout=None):
            self.controls.append((req, timeout))
            entered.set()
            release.wait(2.0)
            return {"ok": True}

        self.client.control.side_effect = control
        resizer = pi_rc.BridgeResize(self.client, "name", timeout=1.0)
        self.addCleanup(release.set)
        resizer.submit(90, 30)
        self.assertTrue(entered.wait(2.0))
        # The round trip is mid-flight when close begins (the release is
        # only now handed to the worker); close waits it out instead of
        # leaving the connection half-served.
        release.set()
        resizer.close()
        self.assertFalse(resizer._thread.is_alive())

    def test_a_worker_past_its_join_fails_the_close(self):
        entered = threading.Event()
        release = threading.Event()

        def control(req, timeout=None):
            self.controls.append((req, timeout))
            entered.set()
            release.wait(5.0)
            return {"ok": True}

        self.client.control.side_effect = control
        resizer = pi_rc.BridgeResize(self.client, "name", timeout=0.1)
        self.addCleanup(resizer._thread.join, 2.0)
        self.addCleanup(release.set)
        resizer.submit(90, 30)
        self.assertTrue(entered.wait(2.0))
        with self.assertRaises(OSError):
            resizer.close()
        self.assertTrue(resizer._thread.is_alive())

    def test_sizes_blocked_behind_one_round_trip_coalesce(self):
        entered = threading.Event()
        release = threading.Event()

        def control(req, timeout=None):
            self.controls.append((req, timeout))
            entered.set()
            release.wait(2.0)
            return {"ok": True}

        self.client.control.side_effect = control
        resizer = pi_rc.BridgeResize(self.client, "name")
        self.addCleanup(release.set)
        self.addCleanup(resizer._thread.join, 2.0)
        resizer.submit(100, 40)
        self.assertTrue(entered.wait(2.0))
        resizer.submit(101, 41)
        resizer.submit(102, 42)
        release.set()
        deadline = time.monotonic() + 2.0
        while len(self.controls) < 2 and time.monotonic() < deadline:
            time.sleep(0.01)
        resizer.close()
        self.assertEqual(self.controls[1][0]["cols"], 102)


class TerminalPresentationTest(unittest.TestCase):
    """The bridge hands the local terminal back on a shell baseline."""

    class FakeTerminal:
        def __init__(self, fail=False, size=(100, 40)):
            self.presentations = []
            self.entered = False
            self.fail = fail
            self.measured = size

        def enter(self):
            if self.fail:
                raise OSError("no terminal")
            self.entered = True

        def restore(self, presentation=b""):
            self.presentations.append(bytes(presentation))

        def size(self):
            return self.measured

        def input_fd(self):
            return None

        def wake_fd(self):
            return None

        def writable_fd(self):
            return None

        def read_input(self, limit):
            return None

        def write_output(self, data):
            return len(data)

        def take_resize(self):
            return False

    def setUp(self):
        self.relay, self.peer = socket.socketpair()

    def tearDown(self):
        for sock in (self.relay, self.peer):
            try:
                sock.close()
            except OSError:
                pass

    def _run(self, terminal, send=b""):
        bridge = pi_rc.Bridge(mock.Mock(), self.relay, "name",
                              terminal=terminal)
        self.addCleanup(bridge.resizer.close)
        if send:
            self.peer.sendall(send)
        self.peer.close()
        return bridge.run()

    def test_the_exit_reset_reaches_the_terminal_and_never_the_socket(self):
        terminal = TerminalPresentationTest.FakeTerminal()
        self.assertEqual(self._run(terminal), "closed")
        self.assertEqual(terminal.presentations,
                         [pi_rc.BRIDGE_END_OUTPUT + pi_rc.BRIDGE_TERMINAL_RESET
                          + b"\x1b[40;1H\r\n"],
                         "the baseline, once, after the bridge ended")
        self.assertIn(b"\x1b[?25h", terminal.presentations[0],
                      "the cursor is shown")

    def test_a_main_screen_attach_keeps_its_viewport(self):
        terminal = TerminalPresentationTest.FakeTerminal()
        self.assertEqual(self._run(terminal, b"a frame on the main screen"),
                         "closed")
        [presentation] = terminal.presentations
        self.assertNotIn(b"\x1b[2J", presentation, "nothing is erased")
        self.assertNotIn(b"\x1b[H", presentation, "no home move is sent")
        self.assertNotIn(b"\x1b[?1049l", presentation,
                         "a screen never entered is never left")
        self.assertTrue(presentation.endswith(b"\x1b[40;1H\r\n"),
                        "the prompt starts at the last row of the frame")

    def test_a_terminal_of_unknown_height_still_starts_a_new_line(self):
        terminal = TerminalPresentationTest.FakeTerminal(size=(100, 0))
        self.assertEqual(self._run(terminal, b"a frame on the main screen"),
                         "closed")
        [presentation] = terminal.presentations
        self.assertTrue(presentation.endswith(b"\r\n"),
                        "the prompt starts on a fresh line")
        self.assertNotIn(b"\x1b[H", presentation, "no home move is sent")

    def test_a_session_that_took_the_alternate_screen_leaves_it(self):
        terminal = TerminalPresentationTest.FakeTerminal()
        self.assertEqual(self._run(terminal, b"\x1b[?1049hframe"), "closed")
        [presentation] = terminal.presentations
        self.assertIn(pi_rc.BRIDGE_LEAVE_ALTERNATE, presentation,
                      "the alternate screen is left")
        self.assertNotIn(b"\x1b[2J", presentation, "leaving restores it")
        self.assertFalse(presentation.endswith(b"\x1b[40;1H\r\n"),
                         "the restored cursor is not moved")

    def test_a_bridge_that_never_took_the_terminal_owes_no_reset(self):
        terminal = TerminalPresentationTest.FakeTerminal(fail=True)
        with self.assertRaises(OSError):
            self._run(terminal)
        self.assertEqual(terminal.presentations, [b""],
                         "a failed enter restores without the reset")

    def test_a_session_that_left_the_alternate_screen_is_not_left_again(self):
        terminal = TerminalPresentationTest.FakeTerminal()
        self.assertEqual(
            self._run(terminal, b"\x1b[?1049hframe\x1b[?1049l"), "closed")
        [presentation] = terminal.presentations
        self.assertNotIn(pi_rc.BRIDGE_LEAVE_ALTERNATE, presentation)
        self.assertFalse(presentation.endswith(b"\x1b[40;1H\r\n"))


class ScreenTrackerTest(unittest.TestCase):
    """The tracker reads the bytes the terminal took, and no others."""

    def test_a_sequence_split_across_writes_is_still_read(self):
        tracker = pi_rc.ScreenTracker()
        tracker.feed(b"\x1b[?10")
        self.assertIsNone(tracker.alternate)
        tracker.feed(b"49h")
        self.assertTrue(tracker.alternate, "the split sequence was joined")
        tracker.feed(b"\x1b[?1049l")
        self.assertFalse(tracker.alternate)

    def test_an_unrelated_mode_never_moves_the_screen(self):
        tracker = pi_rc.ScreenTracker()
        tracker.feed(b"\x1b[?25l\x1b[?1000h\x1b[?2026h")
        self.assertIsNone(tracker.alternate, "only a screen mode counts")


class PosixTerminalPresentationTest(unittest.TestCase):
    """The POSIX seam writes the presentation to the local tty, bounded."""

    def setUp(self):
        if sys.platform == "win32":
            self.skipTest("POSIX terminal presentation is unavailable on Windows")
        if not hasattr(os, "openpty"):
            self.skipTest("blocked: the platform has no pty")
        self.master, self.slave = os.openpty()

    def tearDown(self):
        for fd in (self.master, self.slave):
            try:
                os.close(fd)
            except OSError:
                pass

    def _terminal(self):
        import pi_platform
        terminal = pi_platform.PosixTerminal(fd=self.slave, out_fd=self.slave)
        terminal.enter()
        return terminal

    def test_the_reset_is_written_to_the_terminal(self):
        terminal = self._terminal()
        try:
            terminal.restore(b"RESET-BYTES")
            self.assertEqual(os.read(self.master, 64), b"RESET-BYTES")
        finally:
            terminal.close()

    def test_no_presentation_writes_nothing(self):
        terminal = self._terminal()
        try:
            terminal.restore()
            self.assertFalse(select.select([self.master], [], [], 0.1)[0])
        finally:
            terminal.close()

    def test_a_dumb_terminal_is_left_alone(self):
        terminal = self._terminal()
        try:
            with mock.patch.dict(os.environ, {"TERM": "dumb"}):
                terminal.restore(b"RESET-BYTES")
            self.assertFalse(select.select([self.master], [], [], 0.1)[0])
        finally:
            terminal.close()

    def test_a_non_tty_output_takes_no_bytes(self):
        import pi_platform
        read_fd, write_fd = os.pipe()
        terminal = pi_platform.PosixTerminal(fd=self.slave, out_fd=write_fd)
        terminal.enter()
        try:
            terminal.restore(b"RESET-BYTES")
            self.assertFalse(select.select([read_fd], [], [], 0.1)[0])
        finally:
            terminal.close()
            os.close(read_fd)
            os.close(write_fd)


def main():
    loader = unittest.TestLoader()
    suite = unittest.TestSuite([
        loader.loadTestsFromTestCase(DaemonClientControlTest),
        loader.loadTestsFromTestCase(BridgePumpSocketTest),
        loader.loadTestsFromTestCase(BridgeResizeTest),
        loader.loadTestsFromTestCase(TerminalPresentationTest),
        loader.loadTestsFromTestCase(ScreenTrackerTest),
        loader.loadTestsFromTestCase(PosixTerminalPresentationTest),
    ])
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    sys.exit(main())
