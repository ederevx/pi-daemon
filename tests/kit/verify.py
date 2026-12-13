#!/usr/bin/env python3
"""Prove this copy of the kit is the one its owner published.

Each repository vendors this directory whole, so a copy that has drifted
from the owner's tag cannot be trusted to run the suite: a local manifest
and a locally edited payload agree with each other while both differ from
the release. The manifest's own bytes are therefore pinned in a separate
file beside the payload, and the payload is checked against the manifest.

Nothing here writes: regenerating a pin proves only that a copy agrees
with itself. Publishing is the owner's command (`tests/publish_kit.py`),
and verification is the first thing a suite does, before any scheduling.
"""

import hashlib
import json
import os
import re

MANIFEST = "MANIFEST.json"
PIN = "kit.sha256"
VERSIONS = (1,)
# Written by the interpreter, never published.
CACHE = "__pycache__"
DIGEST = re.compile(r"^[0-9a-f]{64}$")
BUFFER = 64 * 1024


class KitDamaged(Exception):
    """This copy is not the published kit."""


def digest(path):
    """A file's SHA-256, read in chunks so no payload has to fit memory."""
    try:
        if hasattr(hashlib, "file_digest"):
            with open(path, "rb") as handle:
                return hashlib.file_digest(handle, "sha256").hexdigest()
        hasher = hashlib.sha256()
        with open(path, "rb") as handle:
            for block in iter(lambda: handle.read(BUFFER), b""):
                hasher.update(block)
        return hasher.hexdigest()
    except OSError as error:
        raise KitDamaged("cannot read %s: %s" % (path, error))


def path_of(directory=None):
    """The payload directory and the pin beside it."""
    payload = os.path.abspath(directory or os.path.dirname(__file__))
    return payload, os.path.join(os.path.dirname(payload), PIN)


def _regular(path, name):
    """A path this kit may read: a regular file, never a link."""
    if os.path.islink(path) or not os.path.isfile(path):
        raise KitDamaged("%s is missing, linked or not a regular file" % (name,))
    return path


def _pairs(pairs):
    """JSON object pairs, refused when a name repeats."""
    seen = {}
    for name, value in pairs:
        if name in seen:
            raise KitDamaged("%s names %s twice" % (MANIFEST, name))
        seen[name] = value
    return seen


def _payload(directory):
    """Every published file here, and nothing else living beside them."""
    found = set()
    try:
        entries = sorted(os.listdir(directory))
    except OSError as error:
        raise KitDamaged("cannot read %s: %s" % (directory, error))
    for entry in entries:
        if entry == MANIFEST:
            continue
        full = os.path.join(directory, entry)
        if entry == CACHE and not os.path.islink(full) and os.path.isdir(full):
            continue
        if os.path.islink(full) or not os.path.isfile(full):
            raise KitDamaged("%s holds an entry that is not a payload file"
                             % (entry,))
        found.add(entry)
    return found


def _confined(name, directory):
    """A manifest key that names one file of this directory, nothing else."""
    if not isinstance(name, str) or not name:
        raise KitDamaged("%s holds a key that is not a name: %r"
                         % (MANIFEST, name))
    if (name in (".", "..") or name.startswith("/") or "/" in name
            or "\\" in name or os.path.splitdrive(name)[0]):
        raise KitDamaged("%s names a path: %r" % (MANIFEST, name))
    if os.path.normpath(name) != name:
        raise KitDamaged("%s names %r, not a file" % (MANIFEST, name))
    return _regular(os.path.join(directory, name), name)


def verify(directory=None):
    """The manifest of a kit copy that matches its pin, or KitDamaged."""
    payload, pin_path = path_of(directory)
    _regular(pin_path, PIN)
    try:
        with open(pin_path, encoding="utf-8", newline="") as handle:
            pinned = handle.read().strip()
    except (OSError, UnicodeDecodeError) as error:
        raise KitDamaged("cannot read %s: %s" % (PIN, error))
    if not DIGEST.match(pinned):
        raise KitDamaged("%s does not hold a SHA-256 digest" % (PIN,))
    manifest_path = _regular(os.path.join(payload, MANIFEST), MANIFEST)
    try:
        with open(manifest_path, "rb") as handle:
            raw = handle.read()
    except OSError as error:
        raise KitDamaged("cannot read %s: %s" % (MANIFEST, error))
    if hashlib.sha256(raw).hexdigest() != pinned:
        raise KitDamaged("%s is not the one %s pins" % (MANIFEST, PIN))
    try:
        manifest = json.loads(raw.decode("utf-8"), object_pairs_hook=_pairs)
    except (UnicodeDecodeError, ValueError) as error:
        raise KitDamaged("cannot read %s: %s" % (MANIFEST, error))
    if not isinstance(manifest, dict):
        raise KitDamaged("%s is not an object" % (MANIFEST,))
    version = manifest.get("version")
    if type(version) is not int or version not in VERSIONS:
        raise KitDamaged("unsupported kit version: %r" % (version,))
    files = manifest.get("files")
    if not isinstance(files, dict) or not files:
        raise KitDamaged("%s declares no files" % (MANIFEST,))
    for name, expected in files.items():
        full = _confined(name, payload)
        if not isinstance(expected, str) or not DIGEST.match(expected.lower()):
            raise KitDamaged("%s pins no digest for %s" % (MANIFEST, name))
        actual = digest(full)
        if actual != expected.lower():
            raise KitDamaged(
                "%s holds %s, but %s pins %s"
                % (name, actual, MANIFEST, expected))
    present = _payload(payload)
    declared = set(files)
    if present != declared:
        raise KitDamaged(
            "payload differs from the manifest: undeclared %r, absent %r"
            % (sorted(present - declared), sorted(declared - present)))
    return manifest
