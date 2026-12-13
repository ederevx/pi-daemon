"""Sequence and idle accounting for one mailbox store's identities.

A mailbox's head is the last sequence it issued, and its idle stamp is the
last moment anything used it. Both answer questions the store asks about an
identity it already holds, so neither owns storage: the store reads a
snapshot, and these rules say what the numbers in it may be and what a
mailbox made again starts from.
"""

from .error import CommsError

STORE_CORRUPT = "store-corrupt"
# A sequence crosses to the client as a JSON number, so one never passes the
# largest integer a double carries exactly.
MAX_SEQUENCE = (1 << 53) - 2


class MailboxSequence:
    """What a head and an idle stamp may be, and where a new one starts."""

    def _new_recipient(self, provisional, now):
        """A mailbox made for an identity that has none right now.

        Its head is the store's retired high-water, so no sequence this
        identity was ever given is issued a second time beneath a cursor a
        client still holds.
        """
        return {"next_sequence": self._retired_sequence,
                "last_used": now,
                "messages": [],
                "acknowledged": [],
                "provisional": provisional}

    def _last_used_locked(self, agent_id, state):
        """The newer of the durable renewal and the one still unwritten."""
        return max(float(state.get("last_used") or 0.0),
                   self._activity.get(agent_id, 0.0))

    def _touch_locked(self, agent_id, now=None):
        """Renew a mailbox's idle deadline; the next write carries it."""
        self._activity[agent_id] = float(self._clock() if now is None else now)

    def _sequence(self, value):
        """A sequence the client can carry, or a refusal."""
        number = self._whole(value)
        if number > MAX_SEQUENCE:
            raise CommsError(STORE_CORRUPT)
        return number

    def _stamp(self, value):
        """An idle stamp, or a refusal when no clock could have made it."""
        stamp = self._finite(value)
        if stamp < 0:
            raise ValueError("an idle stamp is not before the epoch")
        return stamp
