#!/usr/bin/env python3
"""Publish the kit's manifest and pin: the owner's command, never a copy's.

A consumer verifies with `tests/kit/verify.py` and must not be able to
regenerate what it is verified against, so this command lives outside the
vendored payload and runs only in the owning repository.

    python3 tests/publish_kit.py

It writes `tests/kit/MANIFEST.json` over the payload's own files and
pins that manifest's bytes as `tests/kit.sha256`. Both are written with LF
endings so a platform's newline translation cannot change the digest, and
the payload is re-verified from disk before the command reports success.
"""

import json
import os
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from kit import verify  # noqa: E402


def _write(path, data):
    """Replace one regular file with these bytes, staging them first."""
    if os.path.islink(path) or (os.path.exists(path) and not os.path.isfile(path)):
        raise verify.KitDamaged(
            "refusing to write %s: linked or not a regular file" % (path,))
    descriptor, staged = tempfile.mkstemp(
        prefix="." + os.path.basename(path) + "-",
        dir=os.path.dirname(path))
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(data)
        os.replace(staged, path)
    finally:
        if os.path.lexists(staged):
            os.unlink(staged)


def publish(payload):
    """Write a payload's manifest and the pin kept beside it."""
    _, pin_path = verify.path_of(payload)
    files = {
        name: verify.digest(os.path.join(payload, name))
        for name in sorted(verify._payload(payload))
    }
    document = json.dumps(
        {"version": verify.VERSIONS[-1], "files": files},
        indent=2, sort_keys=False) + "\n"
    manifest_path = os.path.join(payload, verify.MANIFEST)
    for destination in (manifest_path, pin_path):
        if os.path.islink(destination) or (
                os.path.exists(destination) and not os.path.isfile(destination)):
            raise verify.KitDamaged(
                "refusing to publish over %s: linked or not a regular file"
                % (destination,))
    _write(manifest_path, document.encode("utf-8"))
    _write(pin_path, (verify.digest(manifest_path) + "\n").encode("utf-8"))
    return verify.verify(payload)


def main():
    payload, pin_path = verify.path_of(os.path.join(HERE, "kit"))
    manifest = publish(payload)
    print("published %d files, %s=%s"
          % (len(manifest["files"]), verify.PIN,
             open(pin_path, encoding="utf-8").read().strip()))
    return 0


if __name__ == "__main__":
    sys.exit(main())
