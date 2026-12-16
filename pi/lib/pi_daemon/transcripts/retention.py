"""Age-based conversation retention: which conversations outlive the window.

A conversation is a file and nothing else here: one that a stopped record
backs (or any, when the operator declares unbacked conversations the
daemon's), whose window has passed, and that no run holds is deleted,
together with the legacy sidecar an older release kept for it and the
records it backed. Age is the file's own modification time, the one clock a
stopped conversation still moves.
"""

import os
import stat as statlib
import sys
import threading
import time
import traceback

SECONDS_PER_HOUR = 3600.0


class TranscriptRetention:
    """It previews and applies deletion of conversations past the window.

    A sweep is the same decision applied to a bounded, oldest-first batch, so
    an unattended daemon never empties a store nobody reviewed, and a zero
    window disables deletion rather than expiring everything. Only a
    conversation a stopped record still backs is a candidate unless the
    operator declares the unbacked ones, pi's /resume entries, the daemon's
    to clean; otherwise a file the daemon never hosted is left for its owner
    to account for.
    """

    def __init__(self, files, catalog, root, live_files, collect,
                 prune_records, owns, hours, batch=32, interval=0.0,
                 unbacked=False):
        self._files = files
        self._catalog = catalog
        self._root = root
        self._live_files = live_files
        self._collect = collect
        self._prune_records = prune_records
        self._owns = owns
        self._hours = float(hours)
        self._batch = max(1, int(batch))
        self._interval = float(interval)
        self._unbacked = bool(unbacked)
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
        # store the daemon has not yet looked at. A pass that fails is
        # named in the journal and the cadence goes on.
        while not self._stopping.wait(self._interval):
            try:
                self.sweep()
            except Exception:
                traceback.print_exc(file=sys.stderr)

    # -- the decision ------------------------------------------------------

    def supported(self):
        """Whether this platform removes a file by descriptor, which is
        what keeps a swapped path from being deleted in another's place."""
        if not (hasattr(os, "O_DIRECTORY") and hasattr(os, "O_NOFOLLOW")):
            return False
        return (os.open in os.supports_dir_fd
                and os.unlink in os.supports_dir_fd
                and os.stat in os.supports_dir_fd
                and os.stat in os.supports_follow_symlinks)

    def preview(self, now=None):
        """What deletion would take now, oldest first: the operator's review."""
        if not self.supported():
            return []
        now_ns = _now_ns(now)
        live = set(self._live_files() or ())
        found = [candidate for candidate in
                 (self._reviewed(file, now_ns, live)
                  for file in self._catalog.files())
                 if candidate is not None]
        found.sort(key=lambda candidate: (candidate["mtimeNs"],
                                          candidate["path"]))
        return found

    def apply(self, candidates, now=None):
        """Delete reviewed candidates; each is rechecked at its removal."""
        return self._apply(candidates, now)

    def sweep(self, now=None):
        """At most one batch of deletions, oldest first.

        The bound counts what went, so a file that cannot be removed holds
        no other back and the window still moves.
        """
        return self._apply(self.preview(now), now, self._batch)

    def _apply(self, candidates, now, limit=None):
        """Remove candidates in order, at most `limit` of them."""
        now_ns = _now_ns(now)
        results, removed = [], []
        for entry in candidates or ():
            if limit is not None and (len(removed) >= limit
                                      or self._stopping.is_set()):
                break
            if not isinstance(entry, dict):
                continue
            result, file = self._remove(entry, now_ns)
            results.append(result)
            if file is not None:
                removed.append(file)
        if removed:
            self._prune_records(removed)
        return {"deleted": [result["path"] for result in results
                            if result["outcome"] == "deleted"],
                "skipped": [result["path"] for result in results
                            if result["outcome"] != "deleted"],
                "results": results}

    # -- internals ---------------------------------------------------------

    def _reviewed(self, file, now_ns, live):
        """One judged file: a candidate, or nothing. What one file cannot
        be judged for is kept and hides no other."""
        try:
            return self._candidate(file, now_ns, live)
        except Exception:
            traceback.print_exc(file=sys.stderr)
            return None

    def _candidate(self, file, now_ns, live):
        if self._hours <= 0 or file in live or not self._within(file):
            return None
        try:
            stamp = os.lstat(file)
        except OSError:
            return None
        if not _removable(stamp) or not _past(stamp, now_ns, self._window_ns()):
            return None
        header = self._catalog.header(file)
        if not _session_header(header) or not self._eligible(file):
            return None
        return {"path": self._relative(file),
                "sessionId": header["id"],
                "mtimeNs": stamp.st_mtime_ns,
                "size": stamp.st_size,
                "device": stamp.st_dev,
                "inode": stamp.st_ino}

    def _remove(self, entry, now_ns):
        """Delete one reviewed conversation, or keep what no longer matches.

        The conversation's own lock is the outer one and the session
        store's is the inner: two removals cannot interleave, and the
        store's last holder check covers the unlink, so a reservation
        published meanwhile keeps its conversation.
        """
        path = entry.get("path")
        names = _split(path)
        if names is None:
            return {"path": path, "outcome": "skipped"}, None
        slug, name = names
        file = os.path.join(self._root, slug, name)
        try:
            with self._files.hold(file):
                taken = self._collect([file],
                                      lambda files: self._take(slug, name,
                                                               entry, now_ns)
                                      if files else [])
        except Exception:
            # A candidate this daemon cannot take is kept, and named: the
            # batch it sits in must not end on it.
            traceback.print_exc(file=sys.stderr)
            return {"path": path, "outcome": "skipped"}, None
        if not taken:
            return {"path": path, "outcome": "skipped"}, None
        return {"path": path, "outcome": "deleted"}, file

    def _take(self, slug, name, entry, now_ns):
        """Delete this conversation's file, under the store's lock.

        The slug is reopened as a descriptor without following a symlink,
        and the file is checked there: regular, singly linked, and still the
        identity the preview recorded while its window has passed.
        """
        file = os.path.join(self._root, slug, name)
        if self._hours <= 0 or not self.supported():
            return []
        try:
            directory = _open_directory(self._root, slug)
        except OSError:
            return []
        try:
            try:
                stamp = os.stat(name, dir_fd=directory, follow_symlinks=False)
            except OSError:
                return []
            if not _removable(stamp) \
                    or not _past(stamp, now_ns, self._window_ns()) \
                    or not _matches(stamp, entry) \
                    or not self._eligible(file):
                return []
            try:
                os.unlink(name, dir_fd=directory)
            except OSError:
                return []
        finally:
            os.close(directory)
        self._files.forget(file)
        return [file]

    def _window_ns(self):
        return int(self._hours * SECONDS_PER_HOUR * 1e9)

    def _eligible(self, file):
        """A conversation a stopped record backs, or, once the operator has
        declared pi's /resume store the daemon's to clean, any conversation:
        the hold, the link count and the window still decide."""
        return self._unbacked or bool(self._owns(file))

    def _within(self, file):
        """A candidate is a conversation the daemon serves and may delete:
        a regular file in the store, reached without a symlink."""
        if os.path.islink(file) or os.path.islink(os.path.dirname(file)):
            return False
        return self._files.owns(file) and self._relative(file) is not None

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


def _now_ns(now):
    return int((time.time() if now is None else now) * 1e9)


def _open_directory(root, slug):
    """The slug directory, opened without following a symlink."""
    # The flags live here, not at import time: a platform without them
    # still starts the daemon, and `supported()` keeps it from deleting.
    flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0)
    root_fd = os.open(root, flags | getattr(os, "O_NOFOLLOW", 0))
    try:
        return os.open(slug, flags | getattr(os, "O_NOFOLLOW", 0),
                       dir_fd=root_fd)
    finally:
        os.close(root_fd)


def _split(path):
    """The two names a reviewed path is: one slug and one conversation."""
    if not isinstance(path, str) or not path:
        return None
    names = path.split(os.sep)
    if len(names) != 2 or not all(names) or not names[1].endswith(".jsonl"):
        return None
    if os.pardir in names or os.curdir in names:
        return None
    return names[0], names[1]


def _removable(stamp):
    return statlib.S_ISREG(stamp.st_mode) and stamp.st_nlink == 1


def _past(stamp, now_ns, window_ns):
    return stamp.st_mtime_ns <= now_ns - window_ns


def _matches(stamp, entry):
    return (stamp.st_dev == entry.get("device")
            and stamp.st_ino == entry.get("inode")
            and stamp.st_mtime_ns == entry.get("mtimeNs")
            and stamp.st_size == entry.get("size"))


def _session_header(header):
    return (isinstance(header, dict) and header.get("type") == "session"
            and isinstance(header.get("id"), str) and bool(header["id"]))
