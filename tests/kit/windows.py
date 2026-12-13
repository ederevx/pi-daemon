#!/usr/bin/env python3
"""Windows containment: a job object owns the tree from its first instant.

POSIX gives a child its own process group at creation, so nothing has to
be arranged afterwards. Windows has no such thing: a job object is what
owns a tree, and a process that starts before it is assigned can create a
descendant that escapes.

So the launch is transactional and the object comes first: the job object
is created and limited with KILL_ON_JOB_CLOSE, the process is created
suspended with the job's own handles already prepared, assigned, and only
then resumed. Any failure terminates and reaps whatever was created,
releases every handle it still holds — one failing release never hides
another — and raises. A launch that did not establish containment never
returns a process a caller might mistake for a contained one.

Standard handles are inherited through a handle list, never by leaving
them inheritable for the whole process: two launches at once on different
threads would otherwise let each child inherit the other's log. The API is
injected so the ordering, handle ownership and every rollback path can be
proved where Windows itself is not available.
"""

import ctypes
import ctypes.wintypes as wintypes
import subprocess

from . import process_containment as trees

CREATE_SUSPENDED = 0x00000004
CREATE_UNICODE_ENVIRONMENT = 0x00000400
EXTENDED_STARTUPINFO_PRESENT = 0x00080000
STARTF_USESTDHANDLES = 0x00000100
JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9
KILL_ON_JOB_CLOSE = 0x2000
PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x00020002
HANDLE_FLAG_INHERIT = 0x00000001
DUPLICATE_SAME_ACCESS = 0x00000002
GENERIC_READ = 0x80000000
GENERIC_WRITE = 0x40000000
FILE_SHARE_ALL = 0x00000007
OPEN_EXISTING = 3
FILE_ATTRIBUTE_NORMAL = 0x00000080
INFINITE = 0xFFFFFFFF
WAIT_OBJECT_0 = 0
WAIT_TIMEOUT = 0x00000102
WAIT_FAILED = 0xFFFFFFFF
NUL_DEVICE = "NUL"
INVALID_HANDLE_VALUE = wintypes.HANDLE(-1).value


class BasicLimits(ctypes.Structure):
    _fields_ = [
        ("PerProcessUserTimeLimit", ctypes.c_int64),
        ("PerJobUserTimeLimit", ctypes.c_int64),
        ("LimitFlags", wintypes.DWORD),
        ("MinimumWorkingSetSize", ctypes.c_size_t),
        ("MaximumWorkingSetSize", ctypes.c_size_t),
        ("ActiveProcessLimit", wintypes.DWORD),
        ("Affinity", ctypes.c_size_t),
        ("PriorityClass", wintypes.DWORD),
        ("SchedulingClass", wintypes.DWORD),
    ]


class IoCounters(ctypes.Structure):
    _fields_ = [
        ("ReadOperationCount", ctypes.c_uint64),
        ("WriteOperationCount", ctypes.c_uint64),
        ("OtherOperationCount", ctypes.c_uint64),
        ("ReadTransferCount", ctypes.c_uint64),
        ("WriteTransferCount", ctypes.c_uint64),
        ("OtherTransferCount", ctypes.c_uint64),
    ]


class ExtendedLimits(ctypes.Structure):
    _fields_ = [
        ("BasicLimitInformation", BasicLimits),
        ("IoInfo", IoCounters),
        ("ProcessMemoryLimit", ctypes.c_size_t),
        ("JobMemoryLimit", ctypes.c_size_t),
        ("PeakProcessMemoryUsed", ctypes.c_size_t),
        ("PeakJobMemoryUsed", ctypes.c_size_t),
    ]


class SecurityAttributes(ctypes.Structure):
    _fields_ = [
        ("nLength", wintypes.DWORD),
        ("lpSecurityDescriptor", ctypes.c_void_p),
        ("bInheritHandle", wintypes.BOOL),
    ]


class StartupInfo(ctypes.Structure):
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
        ("lpReserved2", ctypes.c_void_p),
        ("hStdInput", wintypes.HANDLE),
        ("hStdOutput", wintypes.HANDLE),
        ("hStdError", wintypes.HANDLE),
    ]


class ExtendedStartupInfo(ctypes.Structure):
    _fields_ = [
        ("StartupInfo", StartupInfo),
        ("lpAttributeList", ctypes.c_void_p),
    ]


class ProcessInformation(ctypes.Structure):
    _fields_ = [
        ("hProcess", wintypes.HANDLE),
        ("hThread", wintypes.HANDLE),
        ("dwProcessId", wintypes.DWORD),
        ("dwThreadId", wintypes.DWORD),
    ]


def last_error():
    """The error the last native call recorded, where ctypes keeps one."""
    getter = getattr(ctypes, "get_last_error", None)
    return getter() if getter is not None else 0


class HandleList:
    """The handles a child may inherit, and only those."""

    def __init__(self, kernel32, handles):
        self.kernel32 = kernel32
        self.buffer = ctypes.c_void_p()
        self.size = ctypes.c_size_t(0)
        self._allocate(handles)

    def _allocate(self, handles):
        kernel32 = self.kernel32
        # The sizing call always answers FALSE: what it leaves behind is the
        # buffer length it needs, and a length of zero means it could not.
        kernel32.InitializeProcThreadAttributeList(
            None, 1, 0, ctypes.byref(self.size))
        if self.size.value <= 0:
            raise trees.ContainmentFailure(
                "cannot size an attribute list: %d" % (last_error(),))
        self.buffer = ctypes.create_string_buffer(self.size.value)
        if not kernel32.InitializeProcThreadAttributeList(
                self.buffer, 1, 0, ctypes.byref(self.size)):
            raise trees.ContainmentFailure(
                "cannot create an attribute list: %d" % (last_error(),))
        self._handles = (wintypes.HANDLE * len(handles))(*handles)
        if not kernel32.UpdateProcThreadAttribute(
                self.buffer, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                self._handles, ctypes.sizeof(self._handles), None, None):
            error = last_error()
            self.close()
            raise trees.ContainmentFailure(
                "cannot name the inherited handles: %d" % (error,))

    def startup(self):
        """A STARTUPINFOEXW whose attribute list names exactly these."""
        startup = ExtendedStartupInfo()
        startup.StartupInfo.cb = ctypes.sizeof(ExtendedStartupInfo)
        startup.lpAttributeList = ctypes.cast(self.buffer, ctypes.c_void_p)
        return startup

    def close(self):
        if self.buffer:
            self.kernel32.DeleteProcThreadAttributeList(self.buffer)
            self.buffer = ctypes.c_void_p()


class WindowsApi:
    """The kernel32 calls this launch needs, with their own signatures."""

    def __init__(self, kernel32=None):
        self.kernel32 = kernel32 or ctypes.WinDLL(
            "kernel32", use_last_error=True)
        self._declare()

    def _declare(self):
        kernel32 = self.kernel32
        kernel32.CreateJobObjectW.argtypes = (ctypes.c_void_p, wintypes.LPCWSTR)
        kernel32.CreateJobObjectW.restype = wintypes.HANDLE
        kernel32.SetInformationJobObject.argtypes = (
            wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD)
        kernel32.SetInformationJobObject.restype = wintypes.BOOL
        kernel32.AssignProcessToJobObject.argtypes = (
            wintypes.HANDLE, wintypes.HANDLE)
        kernel32.AssignProcessToJobObject.restype = wintypes.BOOL
        kernel32.CreateProcessW.argtypes = (
            wintypes.LPCWSTR, wintypes.LPWSTR, ctypes.c_void_p, ctypes.c_void_p,
            wintypes.BOOL, wintypes.DWORD, ctypes.c_void_p, wintypes.LPCWSTR,
            ctypes.c_void_p, ctypes.POINTER(ProcessInformation))
        kernel32.CreateProcessW.restype = wintypes.BOOL
        kernel32.ResumeThread.argtypes = (wintypes.HANDLE,)
        kernel32.ResumeThread.restype = wintypes.DWORD
        kernel32.TerminateProcess.argtypes = (wintypes.HANDLE, wintypes.UINT)
        kernel32.TerminateProcess.restype = wintypes.BOOL
        kernel32.WaitForSingleObject.argtypes = (wintypes.HANDLE, wintypes.DWORD)
        kernel32.WaitForSingleObject.restype = wintypes.DWORD
        kernel32.GetExitCodeProcess.argtypes = (
            wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD))
        kernel32.GetExitCodeProcess.restype = wintypes.BOOL
        kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
        kernel32.CloseHandle.restype = wintypes.BOOL
        kernel32.CreateFileW.argtypes = (
            wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
            wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p)
        kernel32.CreateFileW.restype = wintypes.HANDLE
        kernel32.DuplicateHandle.argtypes = (
            wintypes.HANDLE, wintypes.HANDLE, wintypes.HANDLE,
            ctypes.POINTER(wintypes.HANDLE), wintypes.DWORD, wintypes.BOOL,
            wintypes.DWORD)
        kernel32.DuplicateHandle.restype = wintypes.BOOL
        kernel32.GetCurrentProcess.restype = wintypes.HANDLE
        kernel32.InitializeProcThreadAttributeList.argtypes = (
            ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD,
            ctypes.POINTER(ctypes.c_size_t))
        kernel32.InitializeProcThreadAttributeList.restype = wintypes.BOOL
        kernel32.UpdateProcThreadAttribute.argtypes = (
            ctypes.c_void_p, wintypes.DWORD, ctypes.c_size_t, ctypes.c_void_p,
            ctypes.c_size_t, ctypes.c_void_p, ctypes.c_void_p)
        kernel32.UpdateProcThreadAttribute.restype = wintypes.BOOL
        kernel32.DeleteProcThreadAttributeList.argtypes = (ctypes.c_void_p,)
        kernel32.DeleteProcThreadAttributeList.restype = None

    def create_job(self):
        handle = self.kernel32.CreateJobObjectW(None, None)
        if not handle:
            raise trees.ContainmentFailure(
                "cannot create a job object: %d" % (last_error(),))
        return handle

    def limit_job(self, job):
        limits = ExtendedLimits()
        limits.BasicLimitInformation.LimitFlags = KILL_ON_JOB_CLOSE
        if not self.kernel32.SetInformationJobObject(
                job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
                ctypes.byref(limits), ctypes.sizeof(limits)):
            raise trees.ContainmentFailure(
                "cannot limit a job object: %d" % (last_error(),))

    def create_suspended(self, command, cwd, environment_map, log,
                         information):
        """Create the process suspended into `information`, or raise.

        The caller owns `information` from before this call, so a process
        created here is never unknown to the rollback that follows a
        failure — including a failure while releasing the temporary
        handles, which are each released whatever the others did.
        """
        device = stdin = output = attributes = None
        problems = []
        failure = ""
        try:
            device = self._open_device()
            stdin = self._inheritable(device)
            output = self._inheritable(self.standard_output(log))
            attributes = HandleList(self.kernel32, (stdin, output))
            startup = attributes.startup()
            startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES
            startup.StartupInfo.hStdInput = stdin
            startup.StartupInfo.hStdOutput = output
            startup.StartupInfo.hStdError = output
            block = _environment_block(environment_map)
            line = ctypes.create_unicode_buffer(
                subprocess.list2cmdline(list(command)))
            if not self.kernel32.CreateProcessW(
                    None, line, None, None, True,
                    CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT
                    | EXTENDED_STARTUPINFO_PRESENT, block, cwd,
                    ctypes.byref(startup), ctypes.byref(information)):
                failure = "cannot create the process: %d" % (last_error(),)
        except Exception as error:  # noqa: BLE001 - one launch failure
            failure = str(error)
        finally:
            if attributes is not None:
                try:
                    attributes.close()
                except Exception as error:  # noqa: BLE001 - one release
                    problems.append("attribute list: %s" % (error,))
            for handle in (device, stdin, output):
                if handle is None:
                    continue
                try:
                    self.close(handle)
                except Exception as error:  # noqa: BLE001 - one release
                    problems.append("temporary handle: %s" % (error,))
        messages = [message for message in [failure] + problems if message]
        if messages:
            raise trees.ContainmentFailure("; ".join(messages))

    def assign(self, job, information):
        if not self.kernel32.AssignProcessToJobObject(
                job, information.hProcess):
            raise trees.ContainmentFailure(
                "cannot put the process in its job object: %d"
                % (last_error(),))

    def resume(self, information):
        if self.kernel32.ResumeThread(information.hThread) == 0xFFFFFFFF:
            raise trees.ContainmentFailure(
                "cannot resume the process: %d" % (last_error(),))

    def terminate(self, information):
        if not self.kernel32.TerminateProcess(information.hProcess, 1):
            raise trees.ContainmentFailure(
                "cannot terminate the process: %d" % (last_error(),))

    def wait(self, information, seconds):
        """True when it ended, False when the wait timed out, else raise."""
        if seconds is None:
            milliseconds = INFINITE
        else:
            milliseconds = int(seconds * 1000)
            if not 0 <= milliseconds < INFINITE:
                raise trees.ContainmentFailure(
                    "unrepresentable wait: %r seconds" % (seconds,))
        status = self.kernel32.WaitForSingleObject(
            information.hProcess, milliseconds)
        if status == WAIT_OBJECT_0:
            return True
        if status == WAIT_TIMEOUT:
            return False
        if status == WAIT_FAILED:
            raise trees.ContainmentFailure(
                "cannot wait for the process: %d" % (last_error(),))
        raise trees.ContainmentFailure(
            "unexpected process wait result: %d" % (status,))

    def exit_code(self, information):
        code = wintypes.DWORD()
        if not self.kernel32.GetExitCodeProcess(
                information.hProcess, ctypes.byref(code)):
            raise trees.ContainmentFailure(
                "cannot read the exit code: %d" % (last_error(),))
        return code.value

    def close(self, handle):
        if not handle:
            return
        if not self.kernel32.CloseHandle(handle):
            raise trees.ContainmentFailure(
                "cannot close a handle: %d" % (last_error(),))

    def standard_output(self, log):
        """The handle a child's stdout gets: the job's own log file."""
        return _os_handle(log.fileno())

    def _open_device(self):
        handle = self.kernel32.CreateFileW(
            NUL_DEVICE, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_ALL, None,
            OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, None)
        if handle is None or handle in (0, INVALID_HANDLE_VALUE):
            raise trees.ContainmentFailure(
                "cannot open the null device: %d" % (last_error(),))
        return handle

    def _inheritable(self, handle):
        """A private inheritable duplicate of one handle."""
        duplicate = wintypes.HANDLE()
        current = self.kernel32.GetCurrentProcess()
        if not self.kernel32.DuplicateHandle(
                current, handle, current, ctypes.byref(duplicate),
                0, True, DUPLICATE_SAME_ACCESS):
            raise trees.ContainmentFailure(
                "cannot duplicate a handle: %d" % (last_error(),))
        return duplicate


class WindowsProcess:
    """The Popen surface the supervisor needs, over a Windows process."""

    def __init__(self, api, information):
        self.api = api
        self.information = information
        self.pid = information.dwProcessId
        self.returncode = None

    def poll(self):
        """Collect the exit code once the process has left, and not before."""
        if self.returncode is not None:
            return self.returncode
        try:
            if self.api.wait(self.information, 0):
                self.returncode = self.api.exit_code(self.information)
        except trees.ContainmentFailure:
            # A failed probe is not an exit: the deadline will decide.
            return None
        return self.returncode

    def wait(self, timeout=None):
        if self.returncode is not None:
            return self.returncode
        if not self.api.wait(self.information, timeout):
            raise subprocess.TimeoutExpired(self.info(), timeout)
        self.returncode = self.api.exit_code(self.information)
        return self.returncode

    def kill(self):
        self.api.terminate(self.information)

    def info(self):
        return "job %s" % (self.pid,)

    def recover(self, job, grace):
        """Retry a failed launch's rollback while its handles remain owned."""
        return _roll_back(self.api, job, self.information, grace)

    def close(self):
        """Release the process handle, once, keeping it until that works."""
        if self.information.hProcess:
            self.api.close(self.information.hProcess)
            self.information.hProcess = None


def launch(api, command, cwd, environment_map, log, grace, poll):
    """Create a contained process, or leave nothing running and raise."""
    job = api.create_job()
    information = ProcessInformation()
    try:
        api.limit_job(job)
        api.create_suspended(command, cwd, environment_map, log, information)
        api.assign(job, information)
        api.resume(information)
        api.close(information.hThread)
        information.hThread = None
        return WindowsProcess(api, information), job
    except Exception as error:
        problems, unresolved = _roll_back(api, job, information, grace)
        message = "%s; rollback left: %s" % (error, "; ".join(problems)) \
            if problems else "%s; rollback could not finish" % (error,)
        if unresolved:
            # Nothing here may claim the process is gone: hand the owned
            # objects to the caller, which finishes the bounded recovery.
            raise trees.IncompleteRollback(
                message, trees.Containment(
                    WindowsProcess(api, information), poll, job=job, api=api)
            ) from error
        if problems:
            raise trees.ContainmentFailure(message) from error
        raise


def _roll_back(api, job, information, grace):
    """End what was created, release every handle, and say what is left.

    Each release is attempted whatever the others did. When termination
    cannot be established the process handle, the thread handle and the
    job object are kept: closing them would not end the process and would
    leave nobody owning it, so the caller is told the rollback is
    unresolved and keeps them for its own bounded recovery.
    """
    problems = []
    unresolved = False
    if information is not None and information.hProcess:
        try:
            api.terminate(information)
        except trees.ContainmentFailure as error:
            problems.append(str(error))
        try:
            if not api.wait(information, grace):
                problems.append("the process did not end within %g s" % (grace,))
                unresolved = True
        except trees.ContainmentFailure as error:
            problems.append(str(error))
            unresolved = True
        if not unresolved:
            for name in ("hThread", "hProcess"):
                handle = getattr(information, name)
                if not handle:
                    continue
                try:
                    api.close(handle)
                    setattr(information, name, None)
                except trees.ContainmentFailure as error:
                    problems.append(str(error))
    if not unresolved:
        try:
            api.close(job)
        except trees.ContainmentFailure as error:
            problems.append(str(error))
    return problems, unresolved


def _os_handle(fd):
    import msvcrt

    return msvcrt.get_osfhandle(fd)


def _environment_block(environment_map):
    """The CREATE_UNICODE_ENVIRONMENT block: sorted, NUL-separated, doubled."""
    entries = sorted(
        "%s=%s" % (name, value) for name, value in environment_map.items())
    return ctypes.create_unicode_buffer("\0".join(entries) + "\0\0")
