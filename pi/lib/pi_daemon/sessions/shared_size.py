"""The sizes of a run's attached terminals, and the one its child takes."""


class SharedSize:
    """Each terminal's own size, and the one size its child is given."""

    def __init__(self, policy):
        self.policy = policy
        self._sizes = {}
        self._named = set()
        self._given = None

    def admit(self, viewer_id, cols, rows, named=False):
        """Record a terminal's size; the newest report orders last."""
        self._sizes.pop(viewer_id, None)
        self._sizes[viewer_id] = (int(cols), int(rows))
        if named:
            self._named.add(viewer_id)

    def assume(self, cols, rows):
        """A resize that names no terminal (an older client) speaks for
        every terminal that never named itself."""
        for viewer_id in [one for one in self._sizes
                          if one not in self._named]:
            self.admit(viewer_id, cols, rows)

    def forget(self, viewer_id):
        """A terminal's entry as (cols, rows, named), or None."""
        size = self._sizes.pop(viewer_id, None)
        named = viewer_id in self._named
        self._named.discard(viewer_id)
        return None if size is None else size + (named,)

    def shared(self):
        if not self._sizes:
            return None
        if self.policy == "latest":
            return next(reversed(self._sizes.values()))
        return (min(cols for cols, _ in self._sizes.values()),
                min(rows for _, rows in self._sizes.values()))

    def due(self):
        """The shared size when the child has not been given it yet."""
        shared = self.shared()
        return None if shared is None or shared == self._given else shared

    def given(self, size):
        self._given = tuple(size)
