"""Age-based conversation retention: which conversations outlive the window.

A conversation is a file and nothing else here: one whose window has passed
and that no live run announces or names is deleted, together with the sidecar
the index kept for it and the stopped records it backed. Age is the file's own
modification time, the one clock a stopped conversation still moves.
"""

import os
import threading
import time

SECONDS_PER_HOUR = 3600.0
# The identity a preview recorded, rechecked before that exact file goes.
IDENTITY = ("device", "inode", "mtimeNs", "size")


class TranscriptRetention:
    """It previews and applies deletion of conversations past the window.

    A sweep is the same decision applied to a bounded, oldest-first batch, so
    an unattended daemon never empties a store nobody reviewed, and a zero
    window disables deletion rather than expiring everything.
    """

    def __init__(self, index, catalog, root, live_files, prune_records,
                 hours, batch=32, interval=0.0):
        self._index = index
        self._catalog = catalog
        self._root = root
        self._live_files = live_files
        self._prune_records = prune_records
        self._hours = float(hours)
        self._batch = max(1, int(batch))
        self._interval = float(interval)
        self._stopping = threading.Event()

    # -- the schedule ------------------------------------------------------

    def start(self):
        """Automatic sweeping, at most one batch per interval."""
        if self._hours <= 0 or self._interval <= 0:
            return
        threading.Thread(target=self._loop, name="transcript-gc",
                         daemon=True).start()

    def stop(self):
        self._stopping.set()

    def _loop(self):
        # The first pass waits one interval: a boot must not expire a
        # store the daemon has not yet looked at.
        while not self._stopping.wait(self._interval):
            try:
                self.sweep()
            except OSError:
                continue

    # -- the decision ------------------------------------------------------

    def preview(self, now=None):
        """What deletion would take now, oldest first: the operator's review."""
        now_ns = _now_ns(now)
        live = set(self._live_files() or ())
        found = [candidate for candidate in
                 (self._candidate(file, now_ns, live)
                  for file in self._catalog.files())
                 if candidate is not None]
        found.sort(key=lambda candidate: (candidate["mtimeNs"],
                                          candidate["path"]))
        return found

    def apply(self, candidates, now=None):
        """Delete reviewed candidates; each is rechecked at its removal."""
        now_ns = _now_ns(now)
        results = [self._remove(entry, now_ns)
                   for entry in (candidates or ())
                   if isinstance(entry, dict)]
        return {"deleted": [result["path"] for result in results
                            if result["outcome"] == "deleted"],
                "skipped": [result["path"] for result in results
                            if result["outcome"] != "deleted"],
                "results": results}

    def sweep(self, now=None):
        """One bounded batch, oldest first, so unattended deletion stays slow."""
        if self._hours <= 0:
            return {"deleted": [], "skipped": [], "results": []}
        return self.apply(self.preview(now)[:self._batch], now)

    # -- internals ---------------------------------------------------------

    def _candidate(self, file, now_ns, live):
        if self._hours <= 0 or file in live or not self._within(file):
            return None
        try:
            stamp = os.lstat(file)
        except OSError:
            return None
        if stamp.st_mtime_ns > now_ns - self._window_ns():
            return None
        header = self._catalog.header(file)
        if not _session_header(header):
            return None
        return {"path": self._relative(file),
                "sessionId": header["id"],
                "mtimeNs": stamp.st_mtime_ns,
                "size": stamp.st_size,
                "device": stamp.st_dev,
                "inode": stamp.st_ino}

    def _remove(self, entry, now_ns):
        """Delete one reviewed conversation, or keep what no longer matches.

        The last check runs under the file's own index lock, so a run that
        announced the conversation meanwhile is seen and the file stays.
        """
        path = entry.get("path")
        file = self._path(path)
        if file is None:
            return {"path": path, "outcome": "skipped"}
        if not self._index.discard(file, still_stale=lambda: self._stale(
                file, entry, now_ns)):
            return {"path": path, "outcome": "skipped"}
        self._prune_records([file])
        return {"path": path, "outcome": "deleted"}

    def _stale(self, file, entry, now_ns):
        if file in set(self._live_files() or ()):
            return False
        candidate = self._candidate(file, now_ns, ())
        return candidate is not None and all(
            candidate[field] == entry.get(field) for field in IDENTITY)

    def _window_ns(self):
        return int(self._hours * SECONDS_PER_HOUR * 1e9)

    def _within(self, file):
        """A candidate is a conversation the daemon serves and may delete:
        a regular file in the store, reached without a symlink."""
        if os.path.islink(file) or os.path.islink(os.path.dirname(file)):
            return False
        return self._index.owns(file) and self._relative(file) is not None

    def _relative(self, file):
        if not self._root:
            return None
        try:
            relative = os.path.relpath(os.path.realpath(file),
                                       os.path.realpath(self._root))
        except (OSError, ValueError):
            return None
        if os.path.isabs(relative) or relative == os.pardir \
                or relative.startswith(os.pardir + os.sep):
            return None
        return relative

    def _path(self, relative):
        """The conversation a preview named, resolved inside the store."""
        if not isinstance(relative, str) or not relative \
                or os.path.isabs(relative):
            return None
        file = os.path.join(self._root, relative)
        return file if self._relative(file) == relative else None


def _now_ns(now):
    return int((time.time() if now is None else now) * 1e9)


def _session_header(header):
    return (isinstance(header, dict) and header.get("type") == "session"
            and isinstance(header.get("id"), str) and bool(header["id"]))
