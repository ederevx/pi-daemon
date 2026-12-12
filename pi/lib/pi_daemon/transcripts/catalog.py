"""The conversation catalog: which conversations exist, and which file one
is.

It owns no state and runs no sweep, and it never parses a conversation: a
listing is a walk over the session store plus each file's first line.
`holders` names the live run of a conversation and `revivable` the stopped
name it can be hosted under; both are the sessions domain's answers, asked
here rather than guessed.
"""

import hashlib
import json
import os

from .error import CatalogError

HEADER_BYTES = 1 << 16


class ConversationCatalog:
    """It answers which conversations exist and which file a name is."""

    def __init__(self, root, holders, revivable, page=50):
        self._root = root
        self._holders = holders
        self._revivable = revivable
        self._page = int(page)

    # -- listing -----------------------------------------------------------

    def conversations(self, dir_=None, limit=None, after=None):
        """Newest first; `dir_` narrows to one working directory."""
        size = max(1, min(int(limit or self._page), self._page))
        cursor = _cursor(after)
        items = []
        for file in self._files():
            entry = self.entry(file)
            if entry is None:
                continue
            if dir_ is not None and entry["cwd"] != dir_:
                continue
            items.append((entry["mtimeMs"], _digest(file), entry))
        items.sort(key=lambda item: (item[0], item[1]), reverse=True)
        if cursor is not None:
            items = [item for item in items
                     if (item[0], item[1]) < cursor]
        page = items[:size]
        more = len(items) > size
        return {"conversations": [entry for _mtime, _digest_, entry in page],
                "next": _position(page[-1]) if more else None}

    def resolve(self, session_id):
        """The file one session id names, by full id or unique prefix."""
        wanted = (session_id or "").strip()
        if not wanted:
            raise CatalogError("bad-transcript")
        found = []
        for file in self._files():
            entry = self.entry(file)
            if entry is not None and entry["sessionId"] and \
                    entry["sessionId"].startswith(wanted):
                found.append(entry)
        if not found:
            raise CatalogError("no-file")
        if len(found) > 1 and all(entry["sessionId"] != wanted
                                  for entry in found):
            raise CatalogError("ambiguous-session")
        return next((entry for entry in found
                     if entry["sessionId"] == wanted), found[0])

    # -- internals ---------------------------------------------------------

    def _files(self):
        try:
            names = os.listdir(self._root) if self._root else []
        except OSError:
            return []
        files = []
        for name in names:
            directory = os.path.join(self._root, name)
            if os.path.islink(directory) or not os.path.isdir(directory):
                continue
            try:
                entries = os.listdir(directory)
            except OSError:
                continue
            files.extend(os.path.join(directory, entry)
                         for entry in entries
                         if entry.endswith(".jsonl")
                         and not os.path.islink(
                             os.path.join(directory, entry)))
        return files

    # -- files -------------------------------------------------------------

    def files(self):
        """Every conversation file the store holds."""
        return self._files()

    def header(self, file):
        """The first line of one conversation, as a listing reads it."""
        return _header(file)

    def entry(self, file):
        """One conversation's listing record, or None when it is gone.

        Everything here comes from the file itself: its header carries the
        session id and the working directory, and its stamp carries the
        age. A conversation's entry count is nobody's business any more:
        reading one would mean parsing it.
        """
        try:
            stamp = os.stat(file)
        except OSError:
            return None
        header = _header(file)
        holders = list(self._holders(file) or ())
        return {"file": file,
                "sessionId": header.get("id"),
                "cwd": header.get("cwd"),
                "name": header.get("name"),
                "mtimeMs": int(stamp.st_mtime * 1000),
                "size": stamp.st_size,
                "entryCount": None,
                "holder": ({"name": holders[0][0], "state": holders[0][1]}
                           if holders else None),
                "revivable": self._revivable(file)}


def _header(file):
    try:
        with open(file, "rb") as handle:
            raw = handle.readline(HEADER_BYTES)
        loaded = json.loads(raw.decode("utf-8"))
    except (OSError, ValueError, UnicodeDecodeError):
        return {}
    return loaded if isinstance(loaded, dict) else {}


def _digest(file):
    return hashlib.sha256(file.encode("utf-8")).hexdigest()[:16]


def _cursor(after):
    if not isinstance(after, str) or ":" not in after:
        return None
    stamp, _, digest = after.partition(":")
    try:
        return (int(stamp), digest)
    except ValueError:
        raise CatalogError("bad-cursor") from None


def _position(item):
    mtime, digest, _entry = item
    return "%d:%s" % (mtime, digest)
