#!/usr/bin/env python3
# pi/lib/pi_conpty.py - Windows ConPTY backend for the pi-daemon PTY host.
#
# Pure-stdlib ctypes implementation of the Windows pseudoconsole seam.
# It exposes the same duck-typed PtyBackend/PtyChild contract as the
# POSIX backend in pi_platform.py, so pi_platform can lazily import it on
# Windows without the POSIX path noticing anything. kernel32 is loaded
# only behind a sys.platform check, and every import above is
# cross-platform, so importing this module on Linux is safe.
#
# WindowsPtyChild gives the host three things it needs:
#   * output_fd  - one end of a socketpair, select-able on Windows, fed by
#                  a reader thread that pumps the ConPTY output pipe;
#   * master_fd  - a CRT fd over the ConPTY input HANDLE for os.write;
#   * release/wait - a child is spawned suspended, so the host can record
#                  its identity before its first instruction, and is
#                  reaped through the one call the contract names.
#
# Spawn follows node-pty src/win/conpty.cc: CreatePseudoConsole, then a
# STARTUPINFOEXW carrying PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE and
# STARTF_USESTDHANDLES with NULL std handles, then CreateProcessW with
# EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT.

import ctypes
import ctypes.wintypes as wintypes
import os
import select
import socket
import subprocess
import sys
import threading
import time

from pi_platform import TERMINAL_WRITE_SECONDS

_IS_WINDOWS = sys.platform == "win32"

# -- Win32 constants -------------------------------------------------------

_EXTENDED_STARTUPINFO_PRESENT = 0x00080000
_CREATE_SUSPENDED = 0x00000004
_CREATE_UNICODE_ENVIRONMENT = 0x00000400
_STARTF_USESTDHANDLES = 0x00000100
_PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x00020016

_WAIT_OBJECT_0 = 0x00000000
_INFINITE = 0xFFFFFFFF

_GENERIC_READ = 0x80000000
_GENERIC_WRITE = 0x40000000
_FILE_SHARE_READ = 0x00000001
_FILE_SHARE_WRITE = 0x00000002
_OPEN_EXISTING = 3
_INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value

_ENABLE_PROCESSED_INPUT = 0x0001
_ENABLE_LINE_INPUT = 0x0002
_ENABLE_ECHO_INPUT = 0x0004
_ENABLE_WINDOW_INPUT = 0x0008
_ENABLE_QUICK_EDIT_MODE = 0x0040
_ENABLE_EXTENDED_FLAGS = 0x0080
_ENABLE_VIRTUAL_TERMINAL_INPUT = 0x0200
_ENABLE_PROCESSED_OUTPUT = 0x0001
_ENABLE_VIRTUAL_TERMINAL_PROCESSING = 0x0004
# Delay end-of-line wrapping until another character is written.
_DISABLE_NEWLINE_AUTO_RETURN = 0x0008

_CONSOLE_CP_UTF8 = 65001

DEFAULT_COLS = 80
DEFAULT_ROWS = 24

_READ_CHUNK = 65536
_PUMP_TICK = 0.1
_KILL_TICK = 0.05
# CancelSynchronousIo takes a thread handle opened with this access
# right; CancelSynchronousIo is a request, never a guarantee.
_THREAD_TERMINATE = 0x0001
# A pseudoconsole input handle is a pipe that blocks when it fills, and
# the relay writes for every conversation from one thread, so input is
# queued here and dropped oldest-first past this bound instead.
_INPUT_LIMIT = 65536
# ConPTY repaint nudge: a resize event only reaches the child when the
# pseudoconsole size really changes, so signal_winch toggles one cell and
# waits this long before restoring the real size.
_REPAINT_TICK = 0.05


# -- ctypes structures (module-private helpers) ----------------------------

class _COORD(ctypes.Structure):
    """Win32 COORD: SHORT x, SHORT y."""

    _fields_ = [
        ("X", wintypes.SHORT),
        ("Y", wintypes.SHORT),
    ]


class _SMALL_RECT(ctypes.Structure):
    """Win32 SMALL_RECT."""

    _fields_ = [
        ("Left", wintypes.SHORT),
        ("Top", wintypes.SHORT),
        ("Right", wintypes.SHORT),
        ("Bottom", wintypes.SHORT),
    ]


class _STARTUPINFOW(ctypes.Structure):
    """Win32 STARTUPINFOW."""

    _fields_ = [
        ("cb", wintypes.DWORD),
        ("lpReserved", wintypes.LPWSTR),
        ("lpDesktop", wintypes.LPWSTR),
        ("lpTitle", wintypes.LPWSTR),
        ("dwX", wintypes.DWORD),
        ("dwY", wintypes.DWORD),
        ("dwXSize", wintypes.DWORD),
        ("dwYSize", wintypes.DWORD),
        ("dwXCountChars", wintypes.DWORD),
        ("dwYCountChars", wintypes.DWORD),
        ("dwFillAttribute", wintypes.DWORD),
        ("dwFlags", wintypes.DWORD),
        ("wShowWindow", wintypes.WORD),
        ("cbReserved2", wintypes.WORD),
        ("lpReserved2", ctypes.POINTER(ctypes.c_byte)),
        ("hStdInput", wintypes.HANDLE),
        ("hStdOutput", wintypes.HANDLE),
        ("hStdError", wintypes.HANDLE),
    ]


class _STARTUPINFOEXW(ctypes.Structure):
    """Win32 STARTUPINFOEXW: STARTUPINFOW plus the attribute list."""

    _fields_ = [
        ("StartupInfo", _STARTUPINFOW),
        ("lpAttributeList", ctypes.c_void_p),
    ]


class _PROCESS_INFORMATION(ctypes.Structure):
    """Win32 PROCESS_INFORMATION."""

    _fields_ = [
        ("hProcess", wintypes.HANDLE),
        ("hThread", wintypes.HANDLE),
        ("dwProcessId", wintypes.DWORD),
        ("dwThreadId", wintypes.DWORD),
    ]


class _CONSOLE_SCREEN_BUFFER_INFO(ctypes.Structure):
    """Win32 CONSOLE_SCREEN_BUFFER_INFO."""

    _fields_ = [
        ("dwSize", _COORD),
        ("dwCursorPosition", _COORD),
        ("wAttributes", wintypes.WORD),
        ("srWindow", _SMALL_RECT),
        ("dwMaximumWindowSize", _COORD),
    ]


def _environment_block(env):
    """CREATE_UNICODE_ENVIRONMENT block: UTF-16, double-NUL terminated."""
    items = ["%s=%s" % (key, value) for key, value in (env or {}).items()]
    items.sort(key=lambda item: item.upper())
    return ctypes.create_unicode_buffer("\0".join(items) + "\0\0")


class _Kernel32:
    """Loads kernel32 and binds the ConPTY + console prototypes."""

    def __init__(self):
        if not _IS_WINDOWS:
            raise OSError("ConPTY is only available on Windows")
        try:
            self.lib = ctypes.WinDLL("kernel32", use_last_error=True)
            self._bind_conpty()
            self._bind_console()
        except AttributeError as exc:
            raise OSError("ConPTY API unavailable: %s" % (exc,))

    def _bind_conpty(self):
        lib = self.lib
        pointer = ctypes.POINTER
        void_p = ctypes.c_void_p
        lib.CreatePseudoConsole.argtypes = [
            _COORD, wintypes.HANDLE, wintypes.HANDLE, wintypes.DWORD,
            pointer(wintypes.HANDLE)]
        lib.CreatePseudoConsole.restype = ctypes.c_long
        lib.ResizePseudoConsole.argtypes = [wintypes.HANDLE, _COORD]
        lib.ResizePseudoConsole.restype = ctypes.c_long
        lib.ClosePseudoConsole.argtypes = [wintypes.HANDLE]
        lib.ClosePseudoConsole.restype = None
        lib.CreatePipe.argtypes = [
            pointer(wintypes.HANDLE), pointer(wintypes.HANDLE), void_p,
            wintypes.DWORD]
        lib.CreatePipe.restype = wintypes.BOOL
        lib.CreateProcessW.argtypes = [
            wintypes.LPCWSTR, wintypes.LPWSTR, void_p, void_p, wintypes.BOOL,
            wintypes.DWORD, void_p, wintypes.LPCWSTR, void_p,
            pointer(_PROCESS_INFORMATION)]
        lib.CreateProcessW.restype = wintypes.BOOL
        lib.InitializeProcThreadAttributeList.argtypes = [
            void_p, wintypes.DWORD, wintypes.DWORD,
            pointer(ctypes.c_size_t)]
        lib.InitializeProcThreadAttributeList.restype = wintypes.BOOL
        lib.UpdateProcThreadAttribute.argtypes = [
            void_p, wintypes.DWORD, ctypes.c_size_t, void_p,
            ctypes.c_size_t, void_p, void_p]
        lib.UpdateProcThreadAttribute.restype = wintypes.BOOL
        lib.DeleteProcThreadAttributeList.argtypes = [void_p]
        lib.DeleteProcThreadAttributeList.restype = None
        lib.ReadFile.argtypes = [
            wintypes.HANDLE, void_p, wintypes.DWORD,
            pointer(wintypes.DWORD), void_p]
        lib.ReadFile.restype = wintypes.BOOL
        lib.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        lib.WaitForSingleObject.restype = wintypes.DWORD
        lib.GetExitCodeProcess.argtypes = [
            wintypes.HANDLE, pointer(wintypes.DWORD)]
        lib.GetExitCodeProcess.restype = wintypes.BOOL
        lib.TerminateProcess.argtypes = [wintypes.HANDLE, ctypes.c_uint]
        lib.TerminateProcess.restype = wintypes.BOOL
        lib.ResumeThread.argtypes = [wintypes.HANDLE]
        lib.ResumeThread.restype = wintypes.DWORD
        lib.OpenThread.argtypes = [wintypes.DWORD, wintypes.BOOL,
                                   wintypes.DWORD]
        lib.OpenThread.restype = wintypes.HANDLE
        lib.CancelSynchronousIo.argtypes = [wintypes.HANDLE]
        lib.CancelSynchronousIo.restype = wintypes.BOOL
        lib.CloseHandle.argtypes = [wintypes.HANDLE]
        lib.CloseHandle.restype = wintypes.BOOL

    def _bind_console(self):
        lib = self.lib
        pointer = ctypes.POINTER
        void_p = ctypes.c_void_p
        lib.CreateFileW.argtypes = [
            wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, void_p,
            wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
        lib.CreateFileW.restype = wintypes.HANDLE
        lib.GetConsoleMode.argtypes = [
            wintypes.HANDLE, pointer(wintypes.DWORD)]
        lib.GetConsoleMode.restype = wintypes.BOOL
        lib.SetConsoleMode.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        lib.SetConsoleMode.restype = wintypes.BOOL
        lib.GetConsoleScreenBufferInfo.argtypes = [
            wintypes.HANDLE, pointer(_CONSOLE_SCREEN_BUFFER_INFO)]
        lib.GetConsoleScreenBufferInfo.restype = wintypes.BOOL
        lib.WriteFile.argtypes = [
            wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD,
            pointer(wintypes.DWORD), ctypes.c_void_p]
        lib.WriteFile.restype = wintypes.BOOL
        lib.FlushConsoleInputBuffer.argtypes = [wintypes.HANDLE]
        lib.FlushConsoleInputBuffer.restype = wintypes.BOOL
        lib.GetConsoleCP.argtypes = []
        lib.GetConsoleCP.restype = wintypes.UINT
        lib.SetConsoleCP.argtypes = [wintypes.UINT]
        lib.SetConsoleCP.restype = wintypes.BOOL
        lib.GetConsoleOutputCP.argtypes = []
        lib.GetConsoleOutputCP.restype = wintypes.UINT
        lib.SetConsoleOutputCP.argtypes = [wintypes.UINT]
        lib.SetConsoleOutputCP.restype = wintypes.BOOL


def _raise_last_error(message):
    """Raise an OSError carrying the pending Win32 error code."""
    code = ctypes.get_last_error()
    raise OSError(code, "%s: %s" % (message, ctypes.FormatError(code)))


class WindowsPtyChild:
    """One child on one pseudoconsole; all state is instance-owned."""

    def __init__(self):
        self.pid = 0
        self.output_fd = -1
        self.master_fd = -1
        self._api = None
        self._hpc = None
        self._input_read = None
        self._input_write = None
        self._output_read = None
        self._output_write = None
        self._process = None
        self._thread = None
        self._out_sock = None
        self._reader_sock = None
        self._reader_thread = None
        self._reaped = False
        self._exit_code = 0
        self._closed = False
        self.tree_kill_failed = False
        self._input_buffer = bytearray()
        self._input_lock = threading.Lock()
        self._input_ready = threading.Event()
        self._input_thread = None
        # The ConPTY has no queryable size, so the child remembers the
        # size it was spawned with and last resized to.
        self._cols = DEFAULT_COLS
        self._rows = DEFAULT_ROWS

    # -- spawn -------------------------------------------------------------

    def start(self, api, argv, cwd, env, cols, rows):
        """Spawn argv on a fresh pseudoconsole of the given size."""
        self._api = api
        lib = api.lib
        try:
            self._make_pipes(lib)
            self._make_pseudoconsole(lib, cols, rows)
            lib.CloseHandle(self._input_read)
            self._input_read = None
            lib.CloseHandle(self._output_write)
            self._output_write = None
            si_ex, attr_buf = self._make_startupinfo(lib)
            self._create_process(lib, argv, cwd, env, si_ex, attr_buf)
            self._open_master_fd()
            self._start_reader()
            self._cols, self._rows = cols, rows
        except Exception:
            self.close()
            raise

    def _make_pipes(self, lib):
        h_in_read = wintypes.HANDLE()
        h_in_write = wintypes.HANDLE()
        h_out_read = wintypes.HANDLE()
        h_out_write = wintypes.HANDLE()
        if not lib.CreatePipe(ctypes.byref(h_in_read),
                              ctypes.byref(h_in_write), None, 0):
            _raise_last_error("CreatePipe(input)")
        # Store each pipe as it is created so a later failure's close()
        # releases the handles already opened.
        self._input_read = h_in_read.value
        self._input_write = h_in_write.value
        if not lib.CreatePipe(ctypes.byref(h_out_read),
                              ctypes.byref(h_out_write), None, 0):
            _raise_last_error("CreatePipe(output)")
        self._output_read = h_out_read.value
        self._output_write = h_out_write.value

    def _make_pseudoconsole(self, lib, cols, rows):
        hpc = wintypes.HANDLE()
        result = lib.CreatePseudoConsole(
            _COORD(cols, rows), self._input_read, self._output_write, 0,
            ctypes.byref(hpc))
        if result < 0:
            raise OSError("CreatePseudoConsole failed: 0x%08X"
                          % (result & 0xFFFFFFFF))
        self._hpc = hpc

    def _make_startupinfo(self, lib):
        size = ctypes.c_size_t(0)
        lib.InitializeProcThreadAttributeList(None, 1, 0,
                                              ctypes.byref(size))
        buffer = ctypes.create_string_buffer(size.value)
        pointer = ctypes.cast(buffer, ctypes.c_void_p)
        if not lib.InitializeProcThreadAttributeList(
                pointer, 1, 0, ctypes.byref(size)):
            _raise_last_error("InitializeProcThreadAttributeList")
        # lpValue must be the HPCON value itself, not a pointer to it;
        # a byref here silently detaches the child from the pseudoconsole.
        update_ok = lib.UpdateProcThreadAttribute(
            pointer, 0, _PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
            self._hpc, ctypes.sizeof(wintypes.HANDLE),
            None, None)
        if not update_ok:
            lib.DeleteProcThreadAttributeList(pointer)
            _raise_last_error("UpdateProcThreadAttribute")
        si_ex = _STARTUPINFOEXW()
        si_ex.StartupInfo.cb = ctypes.sizeof(_STARTUPINFOEXW)
        si_ex.StartupInfo.dwFlags = _STARTF_USESTDHANDLES
        si_ex.StartupInfo.hStdInput = None
        si_ex.StartupInfo.hStdOutput = None
        si_ex.StartupInfo.hStdError = None
        si_ex.lpAttributeList = pointer
        # The buffer must outlive CreateProcessW; hand it back so the
        # caller keeps a reference while the child is created.
        return si_ex, buffer

    def _create_process(self, lib, argv, cwd, env, si_ex, attr_buf):
        command = ctypes.create_unicode_buffer(
            subprocess.list2cmdline(list(argv)))
        env_block = _environment_block(env)
        cwd_block = ctypes.c_wchar_p(cwd) if cwd else None
        info = _PROCESS_INFORMATION()
        # Suspended, so the host records the child's identity before it
        # executes its first instruction; release resumes the thread.
        created = lib.CreateProcessW(
            None, command, None, None, False,
            _EXTENDED_STARTUPINFO_PRESENT | _CREATE_UNICODE_ENVIRONMENT
            | _CREATE_SUSPENDED,
            env_block, cwd_block, ctypes.byref(si_ex), ctypes.byref(info))
        lib.DeleteProcThreadAttributeList(si_ex.lpAttributeList)
        del attr_buf
        if not created:
            _raise_last_error("CreateProcessW")
        self._process = info.hProcess
        self._thread = info.hThread
        self.pid = int(info.dwProcessId)

    def _open_master_fd(self):
        import msvcrt
        try:
            fd = msvcrt.open_osfhandle(self._input_write, os.O_WRONLY)
        except Exception:
            raise
        else:
            self.master_fd = fd
            self._input_write = None
        self._start_input_pump()

    def _start_reader(self):
        self._out_sock, self._reader_sock = socket.socketpair()
        self.output_fd = self._out_sock.fileno()
        self._reader_thread = threading.Thread(
            target=self._reader_loop, daemon=True)
        self._reader_thread.start()

    def _reader_loop(self):
        while True:
            data = self._read_pipe()
            if not data:
                break
            try:
                self._reader_sock.sendall(data)
            except OSError:
                break
        try:
            self._reader_sock.shutdown(socket.SHUT_WR)
        except OSError:
            pass

    def _read_pipe(self):
        buffer = ctypes.create_string_buffer(_READ_CHUNK)
        read = wintypes.DWORD(0)
        ok = self._api.lib.ReadFile(self._output_read, buffer, _READ_CHUNK,
                                    ctypes.byref(read), None)
        if not ok or read.value == 0:
            return b""
        return buffer.raw[:read.value]

    # -- PtyChild interface ------------------------------------------------

    def output_handle(self):
        return self.output_fd

    def output_valid(self):
        """Whether the output socket is still open.

        output_handle() is a Winsock value, not a CRT descriptor, so the
        socket object itself answers here instead of an fstat on the number.
        """
        sock = self._out_sock
        if sock is None or self.output_fd < 0:
            return False
        try:
            return sock.fileno() >= 0
        except OSError:
            return False

    def read_output(self, limit):
        if self._out_sock is None:
            return b""
        try:
            return self._out_sock.recv(limit)
        except OSError:
            return b""

    def write_input(self, data):
        """Queue input for the child; never block the relay thread.

        The pseudoconsole input handle is a pipe, so a full one would
        hold the single relay thread for every conversation. The pump
        thread owns the real write, and past the bound the oldest queued
        bytes go first, which is what a viewer that outran the child
        already lost.
        """
        if self.master_fd < 0:
            return 0
        with self._input_lock:
            self._input_buffer += data
            if len(self._input_buffer) > _INPUT_LIMIT:
                del self._input_buffer[:len(self._input_buffer)
                                       - _INPUT_LIMIT]
        self._input_ready.set()
        return len(data)

    def _start_input_pump(self):
        self._input_ready.clear()
        self._input_thread = threading.Thread(target=self._input_loop,
                                              daemon=True)
        self._input_thread.start()

    def _input_loop(self):
        while not self._closed:
            if not self._input_ready.wait(_PUMP_TICK):
                continue
            self._input_ready.clear()
            with self._input_lock:
                data = bytes(self._input_buffer)
                self._input_buffer.clear()
            if not data:
                continue
            written = 0
            try:
                while written < len(data):
                    written += os.write(self.master_fd, data[written:])
            except OSError:
                return

    def _stop_input_pump(self):
        self._input_ready.set()
        thread = self._input_thread
        if thread is None:
            return
        thread.join(timeout=1.0)
        if thread.is_alive():
            # Keeping the reference is what makes a pump still parked in a
            # write visible; dropping it would report a thread that is
            # still running as stopped.
            return
        self._input_thread = None

    def resize(self, cols, rows):
        if self._hpc is None:
            return False
        result = self._api.lib.ResizePseudoConsole(
            self._hpc, _COORD(cols, rows))
        if result < 0:
            raise OSError("ResizePseudoConsole failed: 0x%08X"
                          % (result & 0xFFFFFFFF))
        self._cols, self._rows = cols, rows
        return True

    def set_winsize(self, cols, rows):
        try:
            self.resize(cols, rows)
        except OSError:
            pass

    def get_winsize(self):
        return (self._rows, self._cols)

    def signal_winch(self):
        # A pseudoconsole reports a resize to its child only when the
        # size actually changes, so an attach or resize at the current
        # size would stay silent. Toggle one cell, then restore the real
        # size, so the child always sees a change and repaints.
        cols, rows = self._cols, self._rows
        if rows > 1:
            self.set_winsize(cols, rows - 1)
        else:
            self.set_winsize(max(cols - 1, 1), rows)
        time.sleep(_REPAINT_TICK)
        self.set_winsize(cols, rows)

    def exit_abnormal(self, status):
        # GetExitCodeProcess hands back the raw exit code; nonzero means
        # the child died abnormally (a clean quit is 0).
        return bool(status)

    def release(self):
        """Resume the suspended child; the host has recorded its identity."""
        if self._thread is None:
            return
        try:
            if self._api.lib.ResumeThread(self._thread) == 0xFFFFFFFF:
                _raise_last_error("ResumeThread")
        finally:
            self._api.lib.CloseHandle(self._thread)
            self._thread = None

    def poll(self):
        reaped, code = self.wait_nohang()
        return code if reaped else None

    def wait(self, timeout=None):
        """Reap the child and return its exit code, waiting up to timeout."""
        if self._reaped:
            return self._exit_code
        if self._process is None:
            return None
        milliseconds = _INFINITE if timeout is None \
            else max(0, int(timeout * 1000))
        if self._api.lib.WaitForSingleObject(
                self._process, milliseconds) != _WAIT_OBJECT_0:
            raise TimeoutError("the child did not exit in time")
        code = wintypes.DWORD(0)
        if not self._api.lib.GetExitCodeProcess(
                self._process, ctypes.byref(code)):
            _raise_last_error("GetExitCodeProcess")
        self._reaped = True
        self._exit_code = int(code.value)
        return self._exit_code

    def wait_nohang(self):
        if self._reaped:
            return (True, self._exit_code)
        if self._process is None:
            return (False, 0)
        wait = self._api.lib.WaitForSingleObject(self._process, 0)
        if wait != _WAIT_OBJECT_0:
            return (False, 0)
        code = wintypes.DWORD(0)
        if not self._api.lib.GetExitCodeProcess(
                self._process, ctypes.byref(code)):
            return (False, 0)
        self._reaped = True
        self._exit_code = int(code.value)
        return (True, self._exit_code)

    def kill_tree(self, grace):
        """End the root's tree while the root still names its children.

        /T walks the ancestry it finds when it runs, so it goes first: a
        terminated root severs the only evidence of its descendants, and
        Windows termination never reaches children of its own accord.
        TerminateProcess on the root follows only as the fallback for a
        root taskkill could not open, and a /T that failed is remembered:
        the root's exit does not stand in for a tree that was ended.
        """
        if self._process is None:
            return
        if self.wait_nohang()[0]:
            return
        if not self._taskkill_tree(grace):
            self.tree_kill_failed = True
        if not self.wait_nohang()[0]:
            self._terminate_process()
        self._wait_reaped(grace)

    def terminate(self, grace=None):
        """End the child's tree; False when the tree may have survived."""
        self.kill_tree(0.5 if grace is None else grace)
        return self.wait_nohang()[0] and not self.tree_kill_failed

    def _terminate_process(self):
        self._api.lib.TerminateProcess(self._process, 1)

    def _taskkill_tree(self, grace):
        # Same tree kill the platform seam owns for the daemon; the
        # lazy pi_platform import is safe here (it loads this module
        # only behind a runtime platform check, never at import time).
        # taskkill keeps its own command bound: `grace` bounds the reap
        # that follows, and a command cut short would name half a tree.
        if not _IS_WINDOWS:
            return False
        import pi_platform
        return pi_platform.ProcessControl().taskkill_tree(self.pid)

    def _wait_reaped(self, grace):
        deadline = time.time() + max(0.0, grace)
        while time.time() < deadline:
            if self.wait_nohang()[0]:
                return
            time.sleep(_KILL_TICK)

    def close(self):
        """Stop this child's I/O; the process handle stays with its waiter.

        A handle closed under a pending WaitForSingleObject is undefined,
        so the process handles are released by `close_process` once the
        waiter has returned. The pseudoconsole goes first here: its input
        is a pipe, and a pump thread parked in a write into a full one only
        returns when the console closes the read end.
        """
        if self._closed:
            return
        self._closed = True
        self._input_ready.set()
        self._close_pseudoconsole()
        self._stop_input_pump()
        self._close_reader()
        self._close_output_pipe()
        self._close_master_fd()

    def close_process(self):
        """Release the process handles once nothing waits on them."""
        if not self._closed:
            self.close()
        if self._process is not None and not self._reaped:
            self.wait_nohang()
        self._close_process_handles()

    def _close_pseudoconsole(self):
        if self._hpc is None:
            return
        try:
            self._api.lib.ClosePseudoConsole(self._hpc)
        except Exception:
            pass
        self._hpc = None

    def _close_reader(self):
        if self._reader_sock is not None:
            try:
                self._reader_sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
        if self._reader_thread is not None:
            self._reader_thread.join(timeout=1.0)
            self._reader_thread = None
        for sock in (self._out_sock, self._reader_sock):
            if sock is not None:
                try:
                    sock.close()
                except OSError:
                    pass
        self._out_sock = None
        self._reader_sock = None
        self.output_fd = -1

    def _close_output_pipe(self):
        if self._output_read is not None and self._api is not None:
            self._api.lib.CloseHandle(self._output_read)
        self._output_read = None
        if self._output_write is not None and self._api is not None:
            self._api.lib.CloseHandle(self._output_write)
        self._output_write = None

    def _close_master_fd(self):
        if self.master_fd >= 0:
            try:
                os.close(self.master_fd)
            except OSError:
                pass
            self.master_fd = -1
        if self._input_write is not None and self._api is not None:
            self._api.lib.CloseHandle(self._input_write)
        self._input_write = None
        if self._input_read is not None and self._api is not None:
            try:
                self._api.lib.CloseHandle(self._input_read)
            except Exception:
                pass
        self._input_read = None

    def _close_process_handles(self):
        # The primary thread handle belongs to the same spawn: leaving it
        # behind leaks one handle per child abandoned before release().
        for name in ("_thread", "_process"):
            handle = getattr(self, name, None)
            if handle is not None and self._api is not None:
                self._api.lib.CloseHandle(handle)
            setattr(self, name, None)


class WindowsPtyBackend:
    """ConPTY factory: one pseudoconsole per spawned child."""

    name = "windows"

    def __init__(self):
        self._api = _Kernel32()

    @classmethod
    def available(cls):
        if not _IS_WINDOWS:
            return False
        try:
            _Kernel32()
        except Exception:
            return False
        return True

    def spawn(self, argv, cwd, env, cols=DEFAULT_COLS, rows=DEFAULT_ROWS):
        child = WindowsPtyChild()
        child.start(self._api, argv, cwd, env, cols, rows)
        return child


class _Utf8Chunker:
    """Holds back an incomplete trailing UTF-8 sequence across writes.

    WriteFile on CONOUT$ with the UTF-8 code page decodes each call, so a
    multi-byte character split across two relay chunks would be mangled.
    feed() returns the bytes up to the last complete character and keeps
    the remainder (at most three bytes) for the next call.
    """

    def __init__(self):
        self.pending = b""

    def feed(self, data):
        buf = self.pending + data
        cut = self._complete_prefix_length(buf)
        self.pending = buf[cut:]
        return buf[:cut]

    def _complete_prefix_length(self, buf):
        if not buf:
            return 0
        index = len(buf) - 1
        limit = max(0, len(buf) - 4)
        while index > limit and (buf[index] & 0xC0) == 0x80:
            index -= 1
        expected = self._sequence_length(buf[index])
        if expected == 0 or index + expected <= len(buf):
            return len(buf)
        return index

    @staticmethod
    def _sequence_length(lead):
        if lead < 0x80:
            return 1
        if 0xC0 <= lead < 0xE0:
            return 2
        if 0xE0 <= lead < 0xF0:
            return 3
        if 0xF0 <= lead < 0xF8:
            return 4
        return 0


class _Win32InputModeFilter:
    """Swallows ConPTY's DECSET 9001 (Win32 Input Mode) requests.

    conhost/ConPTY asks the hosting terminal to switch to Win32 Input
    Mode by emitting ESC[?9001h (and to leave it with ESC[?9001l). A
    terminal that honors the enable encodes every key as an
    ESC[Vk;Sc;Uc;Kd;Cs;Rc_ record, which the hosted pi TUI cannot decode
    (it understands classic VT and Kitty CSI-u only). Windows Terminal
    also loses Escape and Alt+[ when the mode is toggled (microsoft/
    terminal#17737). This attach client reads the console itself and the
    hosted pi consumes classic VT, so both requests are removed before
    the real terminal sees them and the terminal's mode is left exactly
    as its own ConPTY set it. feed() owns the partial-prefix state so a
    request split across chunks is still swallowed.
    """

    _SEQUENCES = (b"\x1b[?9001h", b"\x1b[?9001l")

    def __init__(self):
        self._pending = b""

    def feed(self, data):
        """Return data with complete requests removed, holding a
        trailing partial request back for the next call."""
        buf = self._pending + data
        self._pending = b""
        for sequence in self._SEQUENCES:
            buf = buf.replace(sequence, b"")
        keep = self._partial_suffix_length(buf)
        if keep:
            self._pending = buf[-keep:]
            buf = buf[:-keep]
        return buf

    def _partial_suffix_length(self, data):
        longest = 0
        for sequence in self._SEQUENCES:
            for length in range(1, len(sequence)):
                if data.endswith(sequence[:length]):
                    longest = max(longest, length)
        return longest


class WindowsConsole:
    """Raw CONIN$/CONOUT$ seam for the Windows pi-rc attach client.

    ReadFile on CONIN$ with ENABLE_VIRTUAL_TERMINAL_INPUT turns every key
    (arrows, function keys, Ctrl combos) into xterm-style VT bytes, which
    is exactly what the hosted pi expects. A daemon reader thread pumps
    those bytes into a socketpair so the select-based relay can watch one
    select-able fd (Windows select only accepts sockets). A console input
    handle is waitable, so the pump uses WaitForSingleObject with a short
    bound and stops cleanly. Console output is mirrored the same way: a
    writer thread owns the blocking CONOUT$ writes behind a socketpair
    front that the relay selects on. Resize is not delivered by ReadFile,
    so take_resize polls the CONOUT$ window size.
    """

    def __init__(self, drain_timeout=2.0):
        self._drain_timeout = drain_timeout
        self._api = None
        self._in_handle = None
        self._out_handle = None
        self._saved_in_mode = None
        self._saved_out_mode = None
        self._saved_in_cp = None
        self._saved_out_cp = None
        self._input_sock = None
        self._reader_sock = None
        self._reader_thread = None
        self._output_sock = None
        self._writer_sock = None
        self._output_thread = None
        self._output_aborted = False
        self._stop = threading.Event()
        self._last_size = None
        self._chunker = _Utf8Chunker()
        self._win32_input_filter = _Win32InputModeFilter()

    # -- TerminalMode interface -------------------------------------------

    def enter(self):
        self.enter_raw()

    def enter_raw(self):
        self._api = _Kernel32()
        lib = self._api.lib
        self._in_handle = self._open_console(
            "CONIN$", _GENERIC_READ | _GENERIC_WRITE)
        self._out_handle = self._open_console(
            "CONOUT$", _GENERIC_READ | _GENERIC_WRITE)
        self._apply_console_modes(lib)
        self._apply_utf8_codepage(lib)
        lib.FlushConsoleInputBuffer(self._in_handle)
        self._last_size = self._query_size()
        self._start_pump()
        self._start_output_pump()

    def _apply_console_modes(self, lib):
        self._saved_in_mode = self._get_mode(self._in_handle)
        self._saved_out_mode = self._get_mode(self._out_handle)
        raw = ~(_ENABLE_LINE_INPUT | _ENABLE_ECHO_INPUT
                | _ENABLE_PROCESSED_INPUT | _ENABLE_WINDOW_INPUT
                | _ENABLE_QUICK_EDIT_MODE)
        in_mode = ((self._saved_in_mode & raw)
                   | _ENABLE_EXTENDED_FLAGS
                   | _ENABLE_VIRTUAL_TERMINAL_INPUT)
        out_mode = (self._saved_out_mode | _ENABLE_PROCESSED_OUTPUT
                    | _ENABLE_VIRTUAL_TERMINAL_PROCESSING
                    | _DISABLE_NEWLINE_AUTO_RETURN)
        self._set_mode(self._in_handle, in_mode)
        self._set_mode(self._out_handle, out_mode)

    def _apply_utf8_codepage(self, lib):
        # ReadFile/WriteFile speak the console code page; UTF-8 keeps the
        # bytes pi's ConPTY emits and the VT input sequences intact.
        self._saved_in_cp = lib.GetConsoleCP()
        self._saved_out_cp = lib.GetConsoleOutputCP()
        lib.SetConsoleCP(_CONSOLE_CP_UTF8)
        lib.SetConsoleOutputCP(_CONSOLE_CP_UTF8)

    def restore(self, presentation=b""):
        self._present(presentation)
        self._stop_pump()
        if not self._stop_output_pump():
            # A writer still parked in a console write: restoring the
            # terminal and closing CONOUT$ under it would be unsafe.
            raise OSError("console output writer did not stop")
        if self._in_handle is not None and self._saved_in_mode is not None:
            self._set_mode(self._in_handle, self._saved_in_mode)
            self._saved_in_mode = None
        if self._out_handle is not None and self._saved_out_mode is not None:
            self._set_mode(self._out_handle, self._saved_out_mode)
            self._saved_out_mode = None
        self._restore_codepage()
        self._close_console()

    def _restore_codepage(self):
        if self._api is None:
            return
        if self._saved_in_cp is not None:
            self._api.lib.SetConsoleCP(self._saved_in_cp)
            self._saved_in_cp = None
        if self._saved_out_cp is not None:
            self._api.lib.SetConsoleOutputCP(self._saved_out_cp)
            self._saved_out_cp = None

    def size(self):
        return self._query_size()

    def _query_size(self):
        if self._out_handle is None or self._api is None:
            return (0, 0)
        info = _CONSOLE_SCREEN_BUFFER_INFO()
        if not self._api.lib.GetConsoleScreenBufferInfo(
                self._out_handle, ctypes.byref(info)):
            return (0, 0)
        cols = info.srWindow.Right - info.srWindow.Left + 1
        rows = info.srWindow.Bottom - info.srWindow.Top + 1
        return (cols, rows)

    # -- input pump --------------------------------------------------------

    def _start_pump(self):
        self._stop.clear()
        self._input_sock, self._reader_sock = socket.socketpair()
        self._input_sock.setblocking(False)
        self._reader_thread = threading.Thread(
            target=self._pump_loop, daemon=True)
        self._reader_thread.start()

    def _pump_loop(self):
        # Capture the socket in a local: _stop_pump closes and clears the
        # field, and the pump must never dereference a cleared attribute.
        reader_sock = self._reader_sock
        buffer = ctypes.create_string_buffer(_READ_CHUNK)
        while not self._stop.is_set():
            wait = self._api.lib.WaitForSingleObject(
                self._in_handle, int(_PUMP_TICK * 1000))
            if wait != _WAIT_OBJECT_0:
                continue
            read = wintypes.DWORD(0)
            ok = self._api.lib.ReadFile(
                self._in_handle, buffer, _READ_CHUNK,
                ctypes.byref(read), None)
            if not ok or read.value == 0:
                break
            try:
                reader_sock.sendall(buffer.raw[:read.value])
            except OSError:
                break
        try:
            reader_sock.shutdown(socket.SHUT_WR)
        except OSError:
            pass

    def _stop_pump(self):
        self._stop.set()
        if self._reader_thread is not None:
            self._reader_thread.join(timeout=1.0)
            self._reader_thread = None
        for name in ("_input_sock", "_reader_sock"):
            sock = getattr(self, name)
            if sock is not None:
                try:
                    sock.close()
                except OSError:
                    pass
                setattr(self, name, None)

    def input_fd(self):
        if self._input_sock is None:
            return None
        return self._input_sock.fileno()

    # -- output pump -------------------------------------------------------

    def _start_output_pump(self):
        self._output_aborted = False
        self._output_sock, self._writer_sock = socket.socketpair()
        self._output_sock.setblocking(False)
        self._output_thread = threading.Thread(
            target=self._output_loop, daemon=True)
        try:
            self._output_thread.start()
        except Exception:
            # The pump never took the seam over: leave no sockets or
            # thread field behind for restore to trip over.
            self._output_thread = None
            self._close_output_sockets()
            raise

    def _output_loop(self):
        # Capture the socket in a local: _stop_output_pump closes and
        # clears the attribute, and the writer must never dereference a
        # cleared one.
        writer_sock = self._writer_sock
        try:
            while True:
                data = writer_sock.recv(_READ_CHUNK)
                if not data:
                    break
                data = self._win32_input_filter.feed(data)
                chunk = self._chunker.feed(data)
                if chunk:
                    self._write_console_chunk(chunk)
        except OSError:
            # Surface the failure to the relay: its next select turns the
            # closed peer into an immediate send error.
            try:
                writer_sock.close()
            except OSError:
                pass
            return
        try:
            writer_sock.shutdown(socket.SHUT_WR)
        except OSError:
            pass

    def _write_console_chunk(self, chunk):
        # A short write is not completion: only the full chunk, written
        # in as many WriteFile calls as it takes, is. An abort abandons
        # the remaining bytes of the chunk in flight.
        buffer = ctypes.create_string_buffer(chunk, len(chunk))
        offset = 0
        while offset < len(chunk):
            if self._output_aborted:
                raise OSError("output aborted")
            written = wintypes.DWORD(0)
            ok = self._api.lib.WriteFile(
                self._out_handle,
                ctypes.byref(buffer, offset),
                len(chunk) - offset,
                ctypes.byref(written), None)
            if not ok or written.value == 0:
                raise OSError("console output failed")
            offset += written.value

    def _cancel_synchronous_io(self, thread):
        # A writer parked in a console write needs the cancellation
        # request; a writer parked in recv exits through the abort flag.
        # Completion is confirmed by the join below, not by this call.
        lib = self._api.lib
        handle = lib.OpenThread(_THREAD_TERMINATE, False,
                                thread.native_id)
        if not handle:
            return
        try:
            lib.CancelSynchronousIo(handle)
        finally:
            lib.CloseHandle(handle)

    def _close_output_sockets(self):
        for name in ("_output_sock", "_writer_sock"):
            pump_sock = getattr(self, name)
            if pump_sock is not None:
                try:
                    pump_sock.close()
                except OSError:
                    pass
                setattr(self, name, None)

    def _present(self, data):
        """Queue the bridge's terminal restore sequence for the writer.

        The bytes ride the same pump as the child's output, so they land
        after everything the child wrote and before the saved console
        modes are restored.
        """
        view = memoryview(data or b"")
        deadline = time.monotonic() + TERMINAL_WRITE_SECONDS
        while view:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return
            sock = self._output_sock
            if sock is None:
                return
            try:
                written = sock.send(view)
                view = view[written:]
                continue
            except (BlockingIOError, InterruptedError):
                pass
            except OSError:
                return
            try:
                select.select([], [sock], [], remaining)
            except (OSError, ValueError):
                return

    def _stop_output_pump(self):
        """Stop the writer and return only once it is confirmed gone.

        What arrived before the stop is drained through EOF first; a
        writer still parked in a console write past the drain budget is
        cancelled. The caller must not restore console state and close
        CONOUT$ before this returns True.
        """
        if self._output_thread is None:
            self._close_output_sockets()
            return True
        sock = self._output_sock
        if sock is not None:
            try:
                sock.shutdown(socket.SHUT_WR)
            except OSError:
                pass
        deadline = time.monotonic() + self._drain_timeout
        thread = self._output_thread
        thread.join(max(0.0, deadline - time.monotonic()))
        if thread.is_alive():
            self._output_aborted = True
            self._cancel_synchronous_io(thread)
            thread.join(timeout=self._drain_timeout)
            if thread.is_alive():
                # Sockets stay open: the writer still holds references
                # to them, and the caller has already been told this
                # stop did not complete.
                return False
        self._output_thread = None
        self._close_output_sockets()
        return True

    def wake_fd(self):
        # Resize has no separate wakeup: the bridge polls take_resize on
        # every select timeout.
        return None

    def writable_fd(self):
        # CONOUT$ is not select-able on Windows; the writer's socketpair
        # front is, and it carries the output until the writer completes
        # the console write.
        if self._output_sock is None:
            return None
        return self._output_sock.fileno()

    def read_input(self, limit=_READ_CHUNK):
        if self._input_sock is None:
            return None
        try:
            return self._input_sock.recv(limit)
        except (BlockingIOError, InterruptedError):
            return None
        except OSError:
            return b""

    def take_resize(self):
        current = self._query_size()
        if current == (0, 0) or current == self._last_size:
            return False
        self._last_size = current
        return True

    def write_output(self, data):
        """Queue output for the writer thread; never block the relay.

        Returns the accepted byte count, 0 when the writer is still
        draining the console and would block, and None when the writer
        is gone. The accepted bytes are consumed completely; the writer
        transforms them (Win32 Input Mode stripping, UTF-8 chunking)
        before its WriteFile calls.
        """
        sock = self._output_sock
        if sock is None or self._api is None:
            return None
        try:
            return sock.send(data)
        except (BlockingIOError, InterruptedError):
            return 0
        except OSError:
            return None

    # -- handles ----------------------------------------------------------

    def _open_console(self, name, access):
        handle = self._api.lib.CreateFileW(
            name, access, _FILE_SHARE_READ | _FILE_SHARE_WRITE, None,
            _OPEN_EXISTING, 0, None)
        if handle in (None, _INVALID_HANDLE_VALUE):
            _raise_last_error("CreateFileW(%s)" % name)
        return handle

    def _get_mode(self, handle):
        mode = wintypes.DWORD(0)
        if not self._api.lib.GetConsoleMode(handle, ctypes.byref(mode)):
            _raise_last_error("GetConsoleMode")
        return mode.value

    def _set_mode(self, handle, mode):
        if not self._api.lib.SetConsoleMode(handle, mode):
            _raise_last_error("SetConsoleMode")

    def _close_console(self):
        for name in ("_in_handle", "_out_handle"):
            handle = getattr(self, name)
            if handle is not None and self._api is not None:
                self._api.lib.CloseHandle(handle)
            setattr(self, name, None)
