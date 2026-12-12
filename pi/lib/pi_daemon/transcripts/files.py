"""The conversation store's files: which ones the daemon may serve.

Every path the wire names passes through here first: a conversation is an
absolute, non-symlink regular file inside the session store, and the locks
this owner keeps are what a deletion holds while it removes one. The index
this module used to host is gone; what remains is ownership and one lock per
conversation, plus the legacy sidecar a deletion cleans up.
"""

import os
import threading

# The suffix the retired positional index wrote beside each conversation.
SIDECAR_SUFFIX = ".idx"


class ConversationFiles:
    """One owner for store containment and per-conversation locking.

    `owns()` answers the containment question; `hold()` is the lock a
    deletion takes so its unlink cannot interleave with another removal of
    the same file; `forget()` removes a legacy sidecar once its
    conversation is gone.
    """

    def __init__(self, root):
        self._root = os.path.abspath(root) if root else None
        self._locks = {}
        self._guard = threading.Lock()

    def owns(self, file):
        """The daemon may serve this file: an absolute, non-symlink
        regular file inside the session store (when a root was given).
        The daemon never reads an arbitrary client-supplied path."""
        if not (isinstance(file, str) and file and os.path.isabs(file)):
            return False
        if self._root is None:
            return os.path.isfile(file) and not os.path.islink(file)
        # realpath both sides: a symlinked slug directory must not let a
        # request escape the store, and the real root may itself be
        # reached through a symlinked ancestor.
        try:
            real = os.path.realpath(file)
            root = os.path.realpath(self._root)
            common = os.path.commonpath([real, root])
        except (OSError, ValueError):
            return False
        return common == root and os.path.isfile(real)

    def hold(self, file):
        """This conversation's own lock, for a caller that removes it.

        Keyed on the resolved path, so two spellings of one file cannot
        remove concurrently; the caller does its work inside the `with`.
        """
        return self._lock_for(os.path.realpath(file))

    def forget(self, file):
        """Drop a conversation's legacy sidecar, once it is being deleted.

        Never builds, refreshes or discovers one: a sidecar is only
        removed here, and only for an already-authorized deletion.
        """
        if not (isinstance(file, str) and file):
            return
        with self._lock_for(os.path.realpath(file)):
            try:
                os.unlink(file + SIDECAR_SUFFIX)
            except OSError:
                pass

    def _lock_for(self, file):
        with self._guard:
            lock = self._locks.get(file)
            if lock is None:
                # Reentrant: a removal holds this lock and, inside it,
                # forgets the conversation's sidecar.
                lock = threading.RLock()
                self._locks[file] = lock
            return lock
