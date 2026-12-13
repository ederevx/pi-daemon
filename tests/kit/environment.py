#!/usr/bin/env python3
"""The environment one test file runs in: its own host, and no live one.

A test process must never read, write or signal the host's own roots: its
home, temp directory, state, config, data and service directories all
belong to the scratch tree of the job that runs it, and no name of a live
service, hosted session or agent survives inheritance.

This is the one owner of that policy. The kit applies it to every job,
pi-daemon's own module-level isolation delegates to it, and a repository
with roots of its own adds them through `roots` — which extends the
common map, never replaces it. `extra` may add variables a job genuinely
needs, and is refused when it reaches for a protected name.
"""

import os
from collections.abc import Mapping

# Directory each group of variables names, inside a job's scratch tree.
ROOTS = {
    "home": ("HOME", "USERPROFILE"),
    "appdata": ("APPDATA",),
    "localappdata": ("LOCALAPPDATA",),
    "temp": ("TEMP", "TMP", "TMPDIR"),
    "runtime": ("XDG_RUNTIME_DIR",),
    "state": ("XDG_STATE_HOME",),
    "config": ("XDG_CONFIG_HOME",),
    "data": ("XDG_DATA_HOME",),
    "agent": ("PI_CODING_AGENT_DIR",),
}

# Names of a live service, hosted session or agent: an inherited value
# would make a test dial, signal or impersonate the host's own daemon.
LIVE = (
    "PI_DAEMON_ENDPOINT",
    "PI_HOSTED", "PI_HOSTED_SESSION",
    "PI_DAEMON_RUN_ID", "PI_DAEMON_RUN_GENERATION",
    "PI_COMMS_AGENT_ID", "PI_COMMS_SPAWN_ID",
    "PI_DELEGATION_GATE", "PI_DELEGATION_BAND_PERCENT",
    "PI_DELEGATION_LARGE_PERCENT",
)

# Windows compares environment names without case; a name that differs
# only in case is the same name there.
CASE_INSENSITIVE = os.name == "nt"

SEPARATORS = ("/", "\\")


def fold(name):
    """A name in the form this platform compares environment names in."""
    return name.casefold() if CASE_INSENSITIVE else name


def _single_component(group):
    """A root's directory name is one component, and nothing else."""
    if not isinstance(group, str) or not group:
        raise ValueError("an environment root needs a name")
    if group in (".", "..") or os.path.isabs(group):
        raise ValueError("an environment root names a directory: %r" % (group,))
    if any(separator in group for separator in SEPARATORS):
        raise ValueError("an environment root names a directory: %r" % (group,))
    if os.path.splitdrive(group)[0]:
        raise ValueError("an environment root names a directory: %r" % (group,))


def _names(group, names):
    """The variables one root serves: nonempty strings, no repeats."""
    if not isinstance(names, (tuple, list)) or not names:
        raise ValueError("environment root %r names no variables" % (group,))
    checked = []
    for name in names:
        if not isinstance(name, str) or not name.strip():
            raise ValueError("environment root %r names no variable" % (group,))
        checked.append(name)
    return tuple(checked)


class JobEnvironment:
    """Builds one job's environment from a scratch tree."""

    def __init__(self, roots=None, cleared=(), extra=None):
        mapping = {group: tuple(names) for group, names in ROOTS.items()}
        claimed = {fold(name) for names in mapping.values() for name in names}
        live = {fold(name) for name in LIVE}
        for group, names in (roots or {}).items():
            _single_component(group)
            if group in mapping:
                raise ValueError("duplicate environment root: %s" % (group,))
            checked = _names(group, names)
            for name in checked:
                if fold(name) in claimed or fold(name) in live:
                    raise ValueError(
                        "environment root %s rebinds a protected variable: %s"
                        % (group, name))
                claimed.add(fold(name))
            mapping[group] = checked
        additional = []
        for name in cleared:
            if not isinstance(name, str) or not name.strip():
                raise ValueError("a cleared variable needs a name")
            if fold(name) in live:
                continue
            if fold(name) in claimed:
                raise ValueError(
                    "%s is a root, not a live identity" % (name,))
            live.add(fold(name))
            additional.append(name)
        self.roots = tuple((group, names) for group, names in mapping.items())
        self.cleared = tuple(LIVE) + tuple(additional)
        self.extra = extra
        self._protected = frozenset(claimed | live)

    def root_variables(self):
        """Every variable the root map names, sorted for a stable report."""
        names = set()
        for _, variables in self.roots:
            names.update(variables)
        return tuple(sorted(names))

    def protected(self):
        """The names this policy owns: no adapter may set them."""
        return self._protected

    def build(self, directory, inherited=None):
        """One job's environment, with every directory under `directory`."""
        source = os.environ if inherited is None else inherited
        # Every protected name goes first, in whatever spelling it arrived:
        # the canonical roots below are then the only ones left.
        environment = {
            name: value for name, value in source.items()
            if fold(name) not in self._protected
        }
        for group, variables in self.roots:
            path = os.path.join(directory, group)
            os.makedirs(path, exist_ok=True)
            for name in variables:
                environment[name] = path
        if self.extra is not None:
            added = self.extra(directory)
            if added is None:
                added = {}
            if not isinstance(added, Mapping):
                raise ValueError(
                    "an adapter must return an environment mapping")
            checked = {}
            for name, value in added.items():
                if (not isinstance(name, str) or not name
                        or "=" in name or "\0" in name):
                    raise ValueError(
                        "an adapter supplied an invalid variable name")
                if not isinstance(value, str) or "\0" in value:
                    raise ValueError(
                        "an adapter supplied an invalid variable value")
                if fold(name) in self._protected:
                    raise ValueError("an adapter may not set %s" % (name,))
                checked[name] = value
            environment.update(checked)
        return environment
