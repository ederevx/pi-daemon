"""The transcripts domain's control operations and error projection."""

import json

from ..wire import (BAD_CURSOR, BAD_REQUEST, BAD_TRANSCRIPT, NO_INDEX,
                    NO_TRANSCRIPT, error_reply)

FIELDS = ("ref", "full")


class TranscriptOperations:
    """It validates the wire and shapes the reply; the service owns state."""

    def __init__(self, service):
        self._service = service

    def handlers(self):
        return {
            "transcript-open": self.open,
            "transcript-path": self.path,
            "transcript-entries": self.entries,
            "transcript-range": self.range,
            "transcript-tree": self.tree,
            "transcript-stat": self.stat,
            "transcript-rebuild": self.rebuild,
            "transcript-gc-preview": self.gc_preview,
            "transcript-gc-apply": self.gc_apply,
        }

    def open(self, request):
        """A handle plus the index state, so a reader can name the file
        it means without re-announcing a session."""
        reader, failure = self._reader(request)
        if failure is not None:
            return _tag(request, failure)
        state = reader.refresh()
        if reader.header is None:
            return _tag(request, error_reply(NO_INDEX))
        try:
            meta = reader.meta()
        except OSError:
            return _tag(request, error_reply(BAD_TRANSCRIPT))
        meta["ok"] = True
        meta["transcriptId"] = self._service.issue(reader.file)
        meta["index"] = state
        return _tag(request, meta)

    def path(self, request):
        return self._view(request, lambda reader: reader.path(
            leaf_id=request.get("leafId"), fields=_fields(request)))

    def entries(self, request):
        return self._view(request, lambda reader: reader.entries(
            since=request.get("since"), ids=request.get("ids"),
            offset=request.get("offset"), limit=request.get("limit", 200),
            fields=_fields(request)))

    def range(self, request):
        return self._view(request, lambda reader: reader.byte_range(
            request.get("offset", 0), request.get("length", 65536),
            align=request.get("align", "none")))

    def tree(self, request):
        return self._view(request, lambda reader: reader.tree())

    def stat(self, request):
        """Every metadata field but the path itself: a client that asks
        what a conversation is need not learn where it lives."""
        def run(reader):
            meta = reader.meta()
            meta.pop("file", None)
            return meta
        return self._view(request, run)

    def rebuild(self, request):
        """Drop a sidecar and build it again, so a corrupt index is
        repaired through the same writer that made it."""
        file = self._target(request)
        if file is None:
            return _tag(request, error_reply(NO_TRANSCRIPT))
        if not self._service.owns(file):
            return _tag(request, error_reply(BAD_TRANSCRIPT))
        self._service.forget(file)
        reader = self._service.reader(file)
        state = reader.refresh()
        if reader.header is None:
            return _tag(request, error_reply(NO_INDEX))
        return _tag(request, {"ok": True, "index": state})

    # -- retention ---------------------------------------------------------

    def gc_preview(self, request):
        """What the retention window would take now, oldest first: the
        operator reviews this before anything is deleted, one page at a
        time so a large backlog never outgrows a reply frame."""
        retention = self._service.retention()
        if retention is None:
            return _tag(request, error_reply(NO_INDEX))
        offset = _offset(request.get("offset"))
        if offset is None:
            return _tag(request, error_reply(BAD_REQUEST))
        budget = self._service.budget()
        found = retention.preview()
        page = []
        for candidate in found[offset:]:
            if _width({"ok": True, "candidates": page + [candidate],
                       "budget": budget, "next": offset + len(page) + 1}) \
                    > budget:
                # A page that cannot advance would trap the reader on the
                # same cursor; an entry too large to name is a refusal.
                if not page:
                    return _tag(request, error_reply(BAD_REQUEST))
                break
            page.append(candidate)
        more = offset + len(page) < len(found)
        return _tag(request, {"ok": True, "candidates": page,
                              "budget": budget,
                              "next": offset + len(page) if more else None})

    def gc_apply(self, request):
        """Delete reviewed candidates; each is rechecked at its removal.

        A request carries one page: the reply names every candidate, so a
        whole backlog in one call would not fit the frame it answers in.
        """
        retention = self._service.retention()
        if retention is None:
            return _tag(request, error_reply(NO_INDEX))
        candidates = request.get("candidates")
        if not isinstance(candidates, list) \
                or not all(isinstance(entry, dict) for entry in candidates) \
                or _width({"candidates": candidates}) \
                > self._service.budget():
            return _tag(request, error_reply(BAD_REQUEST))
        reply = retention.apply(candidates)
        # One digit per request position: an outcome that repeated each
        # path could outgrow the frame the request itself fit in.
        outcomes = [1 if result["outcome"] == "deleted" else 0
                    for result in reply["results"]]
        return _tag(request, {"ok": True, "outcomes": outcomes,
                              "deleted": sum(outcomes)})

    # -- the one read path -------------------------------------------------

    def _view(self, request, action):
        reader, failure = self._reader(request)
        if failure is not None:
            return _tag(request, failure)
        reader.refresh()
        if reader.header is None:
            return _tag(request, error_reply(NO_INDEX))
        try:
            payload = action(reader)
        except KeyError:
            return _tag(request, error_reply(BAD_CURSOR))
        except (TypeError, ValueError, OSError):
            return _tag(request, error_reply(BAD_REQUEST))
        payload["ok"] = True
        return _tag(request, payload)

    def _reader(self, request):
        file = self._target(request)
        if file is None:
            return None, error_reply(NO_TRANSCRIPT)
        if not self._service.owns(file):
            return None, error_reply(BAD_TRANSCRIPT)
        return self._service.reader(file), None

    def _target(self, request):
        """A handle first, then an explicit file, then the session's own
        announced conversation - the order the client relies on."""
        tid = request.get("transcriptId")
        if isinstance(tid, str) and tid:
            file = self._service.handle(tid)
            if file:
                return file
        file = request.get("file")
        if isinstance(file, str) and file:
            return file
        return self._service.announced(request.get("session"))


def _tag(request, payload):
    """A reply echoes the request id, so a client can match a stale one."""
    rid = request.get("id")
    if isinstance(rid, str) and rid and isinstance(payload, dict):
        payload = dict(payload)
        payload["id"] = rid
    return payload


def _fields(request):
    fields = request.get("fields", "ref")
    return fields if fields in FIELDS else "ref"


def _width(payload):
    """The bytes a payload takes on the wire, as its own frame measures it."""
    return len(json.dumps(payload, separators=(",", ":")))


def _offset(value):
    """A page cursor: absent means the first page."""
    if value is None:
        return 0
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        return None
    return value
