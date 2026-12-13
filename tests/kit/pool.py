"""Run every test file, a bounded number of them at a time.

The pool decides nothing about a test, but it does decide how many run:
the request a caller passes is only a ceiling on top of the host's own,
resolved here, once, in `run`. A caller cannot start more test processes
than this host has processors, whether or not it asked `capacity` first.

Distribution is dynamic — a free slot takes the next job — so one slow
file cannot leave its siblings waiting behind a fixed partition. A job
that fails, or that the pool cannot run at all, never cancels the rest:
the queue drains, and the failure is one named outcome.
"""

import threading
from concurrent.futures import ThreadPoolExecutor, as_completed

from . import capacity


class TestPool:
    """One queue, `workers` at a time, outcomes in job order."""

    def __init__(self, workers=None, process=None, settings=None):
        self.requested = workers
        self.process = process
        self.settings = settings
        self.workers = 0
        self.peak = 0
        self._active = 0
        self._lock = threading.Lock()

    def _enter(self):
        with self._lock:
            self._active += 1
            if self._active > self.peak:
                self.peak = self._active

    def _leave(self):
        with self._lock:
            self._active -= 1

    def _run_one(self, job):
        self._enter()
        try:
            return self.process.execute(job)
        finally:
            self._leave()

    def run(self, jobs):
        """Every job's outcome, indexed by `job.index`."""
        jobs = list(jobs)
        if not jobs:
            raise ValueError("a pool cannot run an empty suite")
        indices = sorted(job.index for job in jobs)
        if indices != list(range(len(jobs))):
            raise ValueError("job indices must be dense and unique, from zero")
        self.workers = capacity.workers(
            len(jobs), self.requested, self.settings)
        self.peak = 0
        outcomes = [None] * len(jobs)
        with ThreadPoolExecutor(max_workers=self.workers) as executor:
            pending = {}
            for job in jobs:
                pending[executor.submit(self._run_one, job)] = job
            for finished in as_completed(pending):
                job = pending[finished]
                try:
                    outcomes[job.index] = finished.result()
                except Exception as error:
                    # A scheduler defect in one job is that job's failure,
                    # reported once, and never the queue's.
                    outcomes[job.index] = self.process.failure(job, error)
        return outcomes
