"""The transcripts domain's state: the index, the handles and the sweep."""

import os
import threading

import pi_transcript

from .catalog import ConversationCatalog
from .retention import TranscriptRetention


class TranscriptService:
    """It owns the index and the read handles; a reader is made per
    request, so a sidecar rebuilt underneath never leaves one stale."""

    def __init__(self, config, store_root, live_files, recorded_file,
                 holders=None, revivable=None, collect=None,
                 prune_records=None):
        self._config = config
        self._root = os.path.abspath(store_root) if store_root else store_root
        self._live_files = live_files
        self._recorded_file = recorded_file
        self._holders = holders
        self._revivable = revivable
        self._collect = collect or (lambda _files, _remove: [])
        self._prune_records = prune_records or (lambda _files: 0)
        self._stopping = threading.Event()
        self._index = None
        self._handles = None
        self._watch = None
        self._catalog = None
        self._retention = None

    def start(self):
        self._index = pi_transcript.TranscriptIndex(
            max_bytes=self._config.transcript_index_max_bytes,
            max_line=self._config.transcript_index_max_line,
            root=self._root)
        self._handles = pi_transcript.TranscriptHandles()
        self._catalog = ConversationCatalog(
            self._index, self._root, self._holders or (lambda _file: []),
            self._revivable or (lambda _file: None),
            self._config.comms_session_page)
        self._watch = pi_transcript.TranscriptIndexWatch(
            self._index, self._root, self._live_files, self._stopping,
            interval=self._config.transcript_index_interval
            if self._config.transcript_index else 0.0)
        self._watch.start()
        self._retention = TranscriptRetention(
            self._index, self._catalog, self._root, self._live_files,
            self._collect, self._prune_records,
            self._retention_owner(),
            self._config.gc_idle_hours,
            batch=self._config.transcript_gc_batch,
            interval=self._config.transcript_gc_interval
            if self._automatic() else 0.0)
        self._retention.start()

    def stop(self):
        self._stopping.set()
        if self._retention is not None:
            self._retention.stop()

    def root(self):
        return self._root

    def catalog(self):
        """The conversations and their activity, over the same index."""
        return self._catalog

    def retention(self):
        """The age window: what a preview would take, and its apply."""
        return self._retention

    def budget(self):
        """The bytes one reply may carry: whatever the frame leaves after
        its own margin, measured on the encoded payload itself."""
        return max(0, self._config.frame_bytes
                   - self._config.comms_frame_margin)

    def _automatic(self):
        """Whether the operator declared this daemon the root's retention
        owner.

        Sweeping automatically is a statement about the store, not a guess:
        both flags say retention for this root is this daemon's to decide,
        so a file the index serves and no live run holds may be aged out
        even when it sits in pi's own conversation tree. Declaring the
        window is not the same as being its only writer: interactive pi
        still writes conversations the daemon must not take unasked, and a
        sweep only ever removes what has passed the window.
        """
        return bool(self._root and self._config.transcript_gc_automatic
                    and self._config.transcript_gc_exclusive)

    def _retention_owner(self):
        """What proves a conversation is the daemon's to delete.

        A declared root needs no per-file proof, because no record has to
        survive the window for its file to stay collectable: the last
        backing of a served conversation is kept, so requiring one would
        strand both. Any other store keeps the backing as its only proof.
        """
        if self._config.transcript_gc_exclusive:
            return lambda _file: True
        return self._revivable or (lambda _file: None)

    def needs_backing(self, file):
        """Whether a stopped record is still this file's only proof.

        On a declared root nothing needs one, so the store may expire the
        last record of a conversation whose file the sweep will take.
        """
        return not self._config.transcript_gc_exclusive and self.owns(file)

    def owns(self, file):
        """The daemon never serves a path outside the conversation store."""
        return self._index is not None and self._index.owns(file)

    def announced(self, session):
        """The file a session announced, never a path the wire chose."""
        return self._recorded_file(session) if session else None

    def handle(self, transcript_id):
        """The file a handle issued by transcript-open still names."""
        if self._index is None:
            return None
        return self._handles.resolve(transcript_id)

    def reader(self, file):
        return pi_transcript.TranscriptReader(self._index, file)

    def issue(self, file):
        return self._handles.issue(file)

    def forget(self, file):
        self._index.forget(file)
