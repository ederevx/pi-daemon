"""The suite's file list, and the order its report is written in.

A suite that discovers its files by directory listing cannot say what it
used to run, and a suite that imports them one by one hides the list in
code. A manifest is a plain file: one name per line, comments allowed,
read in order. It is checked against the tree on every run — a name that
is missing or not a plain file, and a test file the manifest forgot, are
both errors rather than a silent gap in coverage.

The order is the report's, not a dependency: a file that needs another
to have run first is a defect the manifest cannot express.
"""

import os

SEPARATORS = ("/", "\\")


class ManifestError(ValueError):
    """A declared suite that the tree does not match."""


def load(path, directory, suffix):
    """The ordered file names a manifest declares, each checked in place."""
    names = []
    declared = set()
    if os.path.islink(path) or not os.path.isfile(path):
        raise ManifestError("%s is missing, linked or not a regular file" % (path,))
    try:
        with open(path, encoding="utf-8") as handle:
            lines = handle.readlines()
    except OSError as error:
        raise ManifestError("cannot read %s: %s" % (path, error))
    for number, line in enumerate(lines, 1):
        entry = line.split("#", 1)[0].strip()
        if not entry:
            continue
        _check_entry(entry, directory, suffix, path, number)
        if entry in declared:
            raise ManifestError(
                "%s line %d names %s twice" % (path, number, entry))
        declared.add(entry)
        names.append(entry)
    if not names:
        raise ManifestError("%s declares no files" % (path,))
    omitted = undiscovered(names, directory, suffix)
    if omitted:
        raise ManifestError(
            "%s omits test files: %s" % (path, ", ".join(omitted)))
    return tuple(names)


def _check_entry(entry, directory, suffix, path, number):
    """One declared name: a plain file of the declared kind, in the tree."""
    where = "%s line %d" % (path, number)
    if _is_path(entry):
        raise ManifestError("%s names a path, not a file: %s" % (where, entry))
    if not entry.endswith(suffix):
        raise ManifestError(
            "%s names %s, which is not a %s file" % (where, entry, suffix))
    full = os.path.join(directory, entry)
    if os.path.islink(full):
        raise ManifestError("%s names a link: %s" % (where, entry))
    if not os.path.isfile(full):
        raise ManifestError("%s names a missing file: %s" % (where, entry))


def _is_path(entry):
    """Whether a declared name is more than one component of a path."""
    if entry in (".", "..") or os.path.isabs(entry):
        return True
    if any(separator in entry for separator in SEPARATORS):
        return True
    return bool(os.path.splitdrive(entry)[0])


def undiscovered(names, directory, suffix):
    """Test files the tree holds that the manifest does not declare."""
    declared = set(names)
    found = set()
    try:
        entries = os.listdir(directory)
    except OSError as error:
        raise ManifestError("cannot read %s: %s" % (directory, error))
    for entry in entries:
        if entry in declared or not entry.endswith(suffix):
            continue
        found.add(entry)
    return tuple(sorted(found))
