"""The transcripts domain's control operations and error projection."""

import json

from ..wire import BAD_REQUEST, NO_INDEX, error_reply


class TranscriptOperations:
    """It validates the wire and shapes the reply; the service owns state."""

    def __init__(self, service):
        self._service = service

    def handlers(self):
        return {
            "transcript-gc-preview": self.gc_preview,
            "transcript-gc-apply": self.gc_apply,
        }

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


def _tag(request, payload):
    """A reply echoes the request id, so a client can match a stale one."""
    rid = request.get("id")
    if isinstance(rid, str) and rid and isinstance(payload, dict):
        payload = dict(payload)
        payload["id"] = rid
    return payload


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
